import { beforeEach, describe, expect, it } from 'bun:test';
import { Container } from '../container';
import { Container as Injectable } from '../decorators';

class ServiceA {
  readonly id = 'A';
}

class ServiceB {
  readonly id = 'B';
}

describe('Container - duplicate registration', () => {
  let c: Container;

  beforeEach(() => {
    c = new Container();
  });

  describe("default 'replace' policy keeps the 6.x last-registration-wins behaviour", () => {
    it("defaults to 'replace'", () => {
      expect(c.getDuplicateRegistrationPolicy()).toBe('replace');
    });

    it('lets a decorated class be registered again explicitly and drops the cached singleton', () => {
      @Injectable({ container: c })
      class Decorated {}
      const first = c.resolve(Decorated);

      expect(() => c.register(Decorated)).not.toThrow();
      const second = c.resolve(Decorated);
      expect(second).toBeInstanceOf(Decorated);
      expect(second).not.toBe(first);
    });

    it('lets a re-runnable helper rebind a string token', () => {
      c.registerFactory('chatModel', () => 'first');
      c.registerFactory('chatModel', () => 'second');
      expect(c.resolve<string>('chatModel')).toBe('second');

      c.registerValue('chatModel', 'third');
      expect(c.resolve<string>('chatModel')).toBe('third');
    });

    it('keeps two distinct classes that share a name resolvable by class', () => {
      const declare = () => {
        @Injectable({ container: c })
        class Shared {}
        return Shared;
      };
      const One = declare();
      const Two = declare();

      expect(One).not.toBe(Two);
      expect(c.resolve(One)).toBeInstanceOf(One);
      expect(c.resolve(Two)).toBeInstanceOf(Two);
    });
  });

  describe("throws on duplicate registration under the 'error' policy without { replace: true }", () => {
    beforeEach(() => {
      expect(c.setDuplicateRegistrationPolicy('error')).toBe(c);
      expect(c.getDuplicateRegistrationPolicy()).toBe('error');
    });

    it('names the token and the way out in the error', () => {
      c.register(ServiceA);
      expect(() => c.register(ServiceA)).toThrow(
        "Service 'ServiceA' is already registered in the DI container; pass { replace: true } to replace it",
      );
    });

    it('throws when registering the same class twice via register()', () => {
      c.register(ServiceA);
      expect(() => c.register(ServiceA)).toThrow(/already registered|duplicate/i);
    });

    it('throws when registering the same string token twice via registerFactory()', () => {
      c.registerFactory('config', () => ({ env: 'dev' }));
      expect(() => c.registerFactory('config', () => ({ env: 'prod' }))).toThrow(
        /already registered|duplicate/i,
      );
    });

    it('throws when registering the same class twice via registerFactory()', () => {
      c.registerFactory(ServiceA, () => new ServiceA());
      expect(() => c.registerFactory(ServiceA, () => new ServiceA())).toThrow(
        /already registered|duplicate/i,
      );
    });

    it('throws when registering the same string token twice via registerValue()', () => {
      c.registerValue('apiUrl', 'https://v1.example.test');
      expect(() => c.registerValue('apiUrl', 'https://v2.example.test')).toThrow(
        /already registered|duplicate/i,
      );
    });

    it('throws when registering the same class twice via registerValue()', () => {
      c.registerValue(ServiceA, new ServiceA());
      expect(() => c.registerValue(ServiceA, new ServiceA())).toThrow(
        /already registered|duplicate/i,
      );
    });

    it('throws on cross-method collision: register() then registerFactory()', () => {
      c.register(ServiceA);
      expect(() => c.registerFactory(ServiceA, () => new ServiceA())).toThrow(
        /already registered|duplicate/i,
      );
    });

    it('throws on cross-method collision: register() then registerValue()', () => {
      c.register(ServiceA);
      expect(() => c.registerValue(ServiceA, new ServiceA())).toThrow(
        /already registered|duplicate/i,
      );
    });

    it('throws on cross-method collision: registerFactory() then registerValue()', () => {
      c.registerFactory('token', () => 'from-factory');
      expect(() => c.registerValue('token', 'from-value')).toThrow(/already registered|duplicate/i);
    });

    it('throws on cross-method collision: registerValue() then register()', () => {
      c.registerValue(ServiceA, new ServiceA());
      expect(() => c.register(ServiceA)).toThrow(/already registered|duplicate/i);
    });
  });

  describe("explicit replacement with { replace: true } under the 'error' policy", () => {
    beforeEach(() => {
      c.setDuplicateRegistrationPolicy('error');
    });

    it('allows replacing a class registration with register(..., { replace: true })', () => {
      c.register(ServiceA, { singleton: true });
      c.register(ServiceA, { singleton: false, replace: true });

      const first = c.resolve(ServiceA);
      const second = c.resolve(ServiceA);
      expect(first).not.toBe(second);
    });

    it('allows replacing a factory registration with registerFactory(..., { replace: true })', () => {
      c.registerFactory('greeting', () => 'hello');
      c.registerFactory('greeting', () => 'world', { replace: true });

      expect(c.resolve<string>('greeting')).toBe('world');
    });

    it('allows replacing a value registration with registerValue(..., { replace: true })', () => {
      c.registerValue('mode', 'initial');
      c.registerValue('mode', 'replaced', { replace: true });

      expect(c.resolve<string>('mode')).toBe('replaced');
    });

    it('allows cross-method replacement with { replace: true }', () => {
      c.register(ServiceA);
      const override = { id: 'overridden' } as unknown as ServiceA;
      c.registerValue(ServiceA, override, { replace: true });

      expect(c.resolve(ServiceA)).toBe(override);
    });
  });

  describe('singleton cache invalidation on replace', () => {
    it('invalidates cached singleton when replaced via register()', () => {
      c.register(ServiceA, { singleton: true });
      const first = c.resolve(ServiceA);

      c.register(ServiceA, { singleton: true, replace: true });
      const second = c.resolve(ServiceA);

      expect(second).toBeInstanceOf(ServiceA);
      expect(second).not.toBe(first);
    });

    it('invalidates cached singleton when replaced via registerFactory()', () => {
      let count = 0;
      c.registerFactory('counter', () => ({ n: ++count }), { singleton: true });
      const first = c.resolve<{ n: number }>('counter');
      expect(first.n).toBe(1);

      c.registerFactory('counter', () => ({ n: ++count * 10 }), {
        singleton: true,
        replace: true,
      });
      const second = c.resolve<{ n: number }>('counter');
      expect(second.n).toBe(20);
      expect(second).not.toBe(first);
    });

    it('invalidates cached singleton when replaced via registerValue()', () => {
      c.register(ServiceA, { singleton: true });
      const first = c.resolve(ServiceA);

      const replacement = new ServiceA();
      c.registerValue(ServiceA, replacement, { replace: true });
      const second = c.resolve(ServiceA);

      expect(second).toBe(replacement);
      expect(second).not.toBe(first);
    });
  });

  describe('container isolation', () => {
    it('does not collide across two separate Container instances', () => {
      const c1 = new Container();
      const c2 = new Container();

      c1.register(ServiceA);
      c1.registerFactory('sharedToken', () => 'from-c1');
      c1.registerValue('val', 1);

      expect(() => c2.register(ServiceA)).not.toThrow();
      expect(() => c2.registerFactory('sharedToken', () => 'from-c2')).not.toThrow();
      expect(() => c2.registerValue('val', 2)).not.toThrow();

      expect(c1.resolve(ServiceA)).not.toBe(c2.resolve(ServiceA));
      expect(c1.resolve<string>('sharedToken')).toBe('from-c1');
      expect(c2.resolve<string>('sharedToken')).toBe('from-c2');
      expect(c1.resolve<number>('val')).toBe(1);
      expect(c2.resolve<number>('val')).toBe(2);
    });

    it('allows distinct classes in the same container without collision', () => {
      c.register(ServiceA);
      expect(() => c.register(ServiceB)).not.toThrow();
      expect(c.resolve(ServiceA).id).toBe('A');
      expect(c.resolve(ServiceB).id).toBe('B');
    });
  });
});
