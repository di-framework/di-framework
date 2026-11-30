import { beforeEach, describe, expect, it } from 'bun:test';
import { Container } from '../container';
import { Component } from '../decorators';

describe('Container - explicit deps without regex constructor parsing', () => {
  let c: Container;

  beforeEach(() => {
    c = new Container();
  });

  it('resolves a class with minified/mangled parameter names wired with explicit @Component deps without calling constructor.toString()', () => {
    class DepA {
      readonly tag = 'A';
    }
    class DepB {
      readonly tag = 'B';
    }
    class MinifiedService {
      constructor(
        @Component(DepA) public a: DepA,
        @Component(DepB) public b: DepB,
      ) {}
    }

    // Prove resolution does not rely on regex-parsing target.toString()
    Object.defineProperty(MinifiedService, 'toString', {
      value: () => {
        throw new Error('constructor.toString() must not be called for dependency resolution');
      },
    });

    c.register(DepA);
    c.register(DepB);
    c.register(MinifiedService);

    const svc = c.resolve(MinifiedService);
    expect(svc).toBeInstanceOf(MinifiedService);
    expect(svc.a).toBeInstanceOf(DepA);
    expect(svc.b).toBeInstanceOf(DepB);
    expect(svc.a.tag).toBe('A');
    expect(svc.b.tag).toBe('B');
  });

  it('fails fast with a clear error for a multi-arg constructor with no explicit deps declared', () => {
    class DepA {
      readonly tag = 'A';
    }
    class DepB {
      readonly tag = 'B';
    }
    class UnannotatedService {
      constructor(
        public a: DepA,
        public b: DepB,
      ) {}
    }

    c.register(DepA);
    c.register(DepB);
    c.register(UnannotatedService);

    expect(() => c.resolve(UnannotatedService)).toThrow(
      /UnannotatedService|explicit|@Component|dependency|parameter/i,
    );
  });

  it('still registers and resolves a zero-arg constructor with no explicit deps required', () => {
    class Plain {
      readonly ok = true;
    }

    c.register(Plain);
    const instance = c.resolve(Plain);
    expect(instance).toBeInstanceOf(Plain);
    expect(instance.ok).toBe(true);
  });
});
