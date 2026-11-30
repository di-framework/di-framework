import { beforeEach, describe, expect, it } from 'bun:test';
import { Container } from '../container';

class RegisteredService {
  readonly id = 'registered';
}

class UnregisteredService {
  readonly id = 'unregistered';
}

class FailingService {
  constructor() {
    throw new Error('boom during construction');
  }
}

interface Plugin {
  name: string;
}

describe('Container - resolveOptional', () => {
  let c: Container;

  beforeEach(() => {
    c = new Container();
  });

  it('returns undefined for an unregistered string token instead of throwing', () => {
    const result = (c as any).resolveOptional('missing-token');
    expect(result).toBeUndefined();
  });

  it('returns undefined for an unregistered class token instead of throwing', () => {
    const result = (c as any).resolveOptional(UnregisteredService);
    expect(result).toBeUndefined();
  });

  it('returns the resolved instance when the token is registered', () => {
    c.register(RegisteredService);
    c.registerValue('featureFlag', false);

    const svc = (c as any).resolveOptional(RegisteredService);
    const flag = (c as any).resolveOptional('featureFlag');

    expect(svc).toBeInstanceOf(RegisteredService);
    expect(svc.id).toBe('registered');
    expect(flag).toBe(false);
  });

  it('rethrows construction errors from a registered bean instead of returning undefined', () => {
    c.register(FailingService);

    expect(() => (c as any).resolveOptional(FailingService)).toThrow('boom during construction');
  });

  it('rethrows factory errors from a registered factory instead of returning undefined', () => {
    c.registerFactory('broken', () => {
      throw new Error('factory failed');
    });

    expect(() => (c as any).resolveOptional('broken')).toThrow('factory failed');
  });
});

describe('Container - resolveAll', () => {
  let c: Container;

  beforeEach(() => {
    c = new Container();
  });

  it('returns an empty array for an unregistered token instead of throwing', () => {
    expect(c.resolveAll('no-plugins')).toEqual([]);
    expect(c.resolveAll(UnregisteredService)).toEqual([]);
  });

  it('returns all registered implementations for a token in registration order', () => {
    c.registerFactory<Plugin>('plugin', () => ({ name: 'first' }), { multi: true });
    c.registerFactory<Plugin>('plugin', () => ({ name: 'second' }), { multi: true });
    c.registerFactory<Plugin>('plugin', () => ({ name: 'third' }), { multi: true });

    const plugins: Plugin[] = c.resolveAll('plugin');
    expect(plugins.map((p) => p.name)).toEqual(['first', 'second', 'third']);
    // Second call hits cached singletons
    expect(c.resolveAll<Plugin>('plugin')[0]).toBe(plugins[0]);
  });

  it('supports multi-bindings via register(), registerFactory(Class), and registerValue()', () => {
    let initCount = 0;
    class MultiClass {
      onInit() {
        initCount++;
      }
    }

    c.register(MultiClass, { multi: true });
    c.registerFactory(MultiClass, () => new MultiClass(), { multi: true });
    c.registerValue(MultiClass, new MultiClass(), { multi: true });

    const instances = c.resolveAll(MultiClass);
    expect(instances).toHaveLength(3);
    expect(initCount).toBe(2);
  });

  it('falls back to a single-element array when only a single binding is registered', () => {
    c.register(RegisteredService);
    const results = c.resolveAll(RegisteredService);
    expect(results).toHaveLength(1);
    expect(results[0]).toBeInstanceOf(RegisteredService);
  });

  it('detects circular dependencies during resolveAll', () => {
    c.registerFactory(
      'cyclic-multi',
      () => {
        c.resolveAll('cyclic-multi');
        return {};
      },
      { multi: true },
    );

    expect(() => c.resolveAll('cyclic-multi')).toThrow(/Circular dependency/i);
  });

  it('rethrows construction errors from a registered multi-binding instead of returning []', () => {
    c.registerFactory<Plugin>('plugin', () => ({ name: 'ok' }), { multi: true });
    c.registerFactory<Plugin>(
      'plugin',
      () => {
        throw new Error('plugin init failed');
      },
      { multi: true },
    );

    expect(() => c.resolveAll('plugin')).toThrow('plugin init failed');
  });
});
