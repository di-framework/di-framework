import { describe, expect, it } from 'bun:test';
import { ApplicationContext } from '../application-context';
import { Container } from '../container';
import { Component } from '../decorators';
import type { ILifecycleService } from '../types';

describe('Lifecycle hooks (onInit / onDestroy)', () => {
  it('invokes onInit after constructor injection in dependency order', () => {
    const events: string[] = [];

    class B implements ILifecycleService {
      onInit(): void {
        events.push('B:init');
      }
    }

    class A implements ILifecycleService {
      constructor(@Component(B) readonly b: B) {}

      onInit(): void {
        expect(this.b).toBeInstanceOf(B);
        events.push('A:init');
      }
    }

    const container = new Container();
    container.register(B);
    container.register(A);

    container.resolve(A);

    expect(events).toEqual(['B:init', 'A:init']);
  });

  it('invokes onDestroy on ApplicationContext.stop() in reverse creation order', async () => {
    const events: string[] = [];

    class B implements ILifecycleService {
      onInit(): void {
        events.push('B:init');
      }
      onDestroy(): void {
        events.push('B:destroy');
      }
    }

    class A implements ILifecycleService {
      constructor(@Component(B) readonly b: B) {}

      onInit(): void {
        events.push('A:init');
      }
      onDestroy(): void {
        events.push('A:destroy');
      }
    }

    const container = new Container();
    container.register(B);
    container.register(A);

    const context = ApplicationContext.builder(container).bootstrap(A);
    await context.start();
    await context.stop();

    expect(events).toEqual(['B:init', 'A:init', 'A:destroy', 'B:destroy']);
  });

  it('calls singleton onInit/onDestroy once and does not destroy transients on stop()', async () => {
    let singletonInitCount = 0;
    let singletonDestroyCount = 0;
    let transientInitCount = 0;
    let transientDestroyCount = 0;

    class SingletonService implements ILifecycleService {
      onInit(): void {
        singletonInitCount++;
      }
      onDestroy(): void {
        singletonDestroyCount++;
      }
    }

    class TransientService implements ILifecycleService {
      onInit(): void {
        transientInitCount++;
      }
      onDestroy(): void {
        transientDestroyCount++;
      }
    }

    const container = new Container();
    container.register(SingletonService, { singleton: true });
    container.register(TransientService, { singleton: false });

    const context = ApplicationContext.builder(container);
    await context.start();

    const s1 = container.resolve(SingletonService);
    const s2 = container.resolve(SingletonService);
    expect(s1).toBe(s2);
    expect(singletonInitCount).toBe(1);

    const t1 = container.resolve(TransientService);
    const t2 = container.resolve(TransientService);
    expect(t1).not.toBe(t2);
    expect(transientInitCount).toBe(2);

    await context.stop();
    await context.stop();

    expect(singletonDestroyCount).toBe(1);
    expect(transientDestroyCount).toBe(0);
  });

  it('continues running remaining async onDestroy hooks when one rejects and surfaces the error', async () => {
    const events: string[] = [];

    class B implements ILifecycleService {
      async onDestroy(): Promise<void> {
        events.push('B:destroy');
      }
    }

    class A implements ILifecycleService {
      constructor(@Component(B) readonly b: B) {}

      async onDestroy(): Promise<void> {
        events.push('A:destroy');
        throw new Error('A destroy failed');
      }
    }

    const container = new Container();
    container.register(B);
    container.register(A);

    const context = ApplicationContext.builder(container).bootstrap(A);
    await context.start();

    await expect(context.stop()).rejects.toThrow('A destroy failed');
    expect(events).toEqual(['A:destroy', 'B:destroy']);
  });
});
