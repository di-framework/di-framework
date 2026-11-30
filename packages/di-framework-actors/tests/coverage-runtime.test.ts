import { describe, expect, it } from 'bun:test';
import { ActorDeadlineExceededError, ActorNotOwnerError } from '../src/distributed';
import {
  ActorContext,
  ActorMethodNotFoundError,
  ActorRuntime,
  type ActorStorage,
  InMemoryActorStorage,
} from '../src/index';

describe('Coverage Gaps - ActorRuntime', () => {
  it('registers migrations via options and supports constructor/property context injection edge cases', async () => {
    const runtime = new ActorRuntime();

    // 1. Constructor parameter decorator (lines 408-410)
    class CtorParamActor {
      public readonly injected: any;
      constructor(ctx: any) {
        this.injected = ctx;
      }
      getActorId() {
        return this.injected?.actorId;
      }
    }
    ActorContext()(CtorParamActor, undefined, 0);

    // 2. ctor.length > 0 succeeding with context (lines 412-413)
    class CtorLengthOkActor {
      public readonly injected: any;
      constructor(ctx: any) {
        this.injected = ctx;
      }
      getActorId() {
        return this.injected?.actorId;
      }
    }

    // 3. ctor.length > 0 throwing when given context, falling back to new ctor() (lines 414-415)
    class CtorLengthFallbackActor {
      constructor(arg?: any) {
        if (arg !== undefined) {
          throw new Error('no args please');
        }
      }
      ping() {
        return 'ok';
      }
    }

    // 4. Read-only context property (lines 425 & 637)
    class ReadOnlyCtxActor {
      notAFunction = 42;
      get readonlyCtx() {
        return ActorContext.current();
      }
      ping() {
        return this.readonlyCtx?.actorId;
      }
    }
    // Register readonlyCtx as a context property with a throwing setter (lines 425 & 637)
    ActorContext()(ReadOnlyCtxActor.prototype, 'readonlyCtx');
    Object.defineProperty(ReadOnlyCtxActor.prototype, 'readonlyCtx', {
      get() {
        return ActorContext.current();
      },
      set() {
        throw new Error('readonly property');
      },
      configurable: true,
    });

    // Register with options.migrations (line 160)
    let migrated = false;
    runtime.register(CtorParamActor, {
      migrations: [
        {
          version: '1',
          description: 'init',
          up: async () => {
            migrated = true;
          },
        },
      ],
    });
    runtime.register([CtorLengthOkActor, CtorLengthFallbackActor, ReadOnlyCtxActor] as any[]);

    expect(await runtime.invoke(CtorParamActor, 'k1', 'getActorId', [])).toBe('CtorParamActor:k1');
    expect(migrated).toBe(true);
    expect(await runtime.invoke(CtorLengthOkActor, 'k1', 'getActorId', [])).toBe(
      'CtorLengthOkActor:k1',
    );
    expect(await runtime.invoke(CtorLengthFallbackActor, 'k1', 'ping', [])).toBe('ok');
    expect(await runtime.invoke(ReadOnlyCtxActor, 'k1', 'ping', [])).toBe('ReadOnlyCtxActor:k1');

    // Non-function property on instance (line 629)
    await expect(runtime.invoke(ReadOnlyCtxActor, 'k1', 'notAFunction', [])).rejects.toThrow(
      ActorMethodNotFoundError,
    );

    await runtime.clear();
  });

  it('handles storage adapters without ownership methods', async () => {
    const base = new InMemoryActorStorage();
    const minimalStorage: ActorStorage = {
      get: (a, k) => base.get(a, k),
      set: (a, k, v) => base.set(a, k, v),
      delete: (a, k) => base.delete(a, k),
      has: (a, k) => base.has(a, k),
      keys: (a) => base.keys(a),
      clear: (a) => base.clear(a),
      entries: (a) => base.entries(a),
      beginTransaction: (a, o) => base.beginTransaction(a, o),
    };
    const runtime = new ActorRuntime({ storage: minimalStorage });
    class MinimalActor {
      ping() {
        return 'pong';
      }
    }
    runtime.register(MinimalActor);

    await expect(runtime.acquireActorOwnership(MinimalActor, 'k1')).rejects.toThrow(
      'Storage adapter does not support acquireOwnership.',
    );
    expect(await runtime.getActorOwnership(MinimalActor, 'k1')).toBeNull();
    expect(await runtime.releaseActorOwnership(MinimalActor, 'k1')).toBe(false);
    await runtime.clear();
  });

  it('covers deadline checks, in-flight deduplication, raw idempotency records, and queued idempotency', async () => {
    const storage = new InMemoryActorStorage();
    const runtime = new ActorRuntime({ storage });

    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((r) => {
      releaseFirst = r;
    });
    let calls = 0;

    class SlowActor {
      async block() {
        await firstGate;
        return 'unblocked';
      }
      async count() {
        calls++;
        await new Promise((r) => setTimeout(r, 15));
        return calls;
      }
    }
    runtime.register(SlowActor);

    // 1. Immediate expired deadline (line 475)
    await expect(
      runtime.invoke(SlowActor, 'k1', 'count', [], { deadline: Date.now() - 100 }),
    ).rejects.toThrow(ActorDeadlineExceededError);

    // 2. Concurrent in-flight requestId deduplication (line 513)
    const p1 = runtime.invoke(SlowActor, 'k-inflight', 'count', [], { requestId: 'dup-1' });
    await new Promise((r) => setTimeout(r, 5));
    const p2 = runtime.invoke(SlowActor, 'k-inflight', 'count', [], { requestId: 'dup-1' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(1);
    expect(r2).toBe(1);

    // 3. Raw idempotency record before queue (line 521)
    const txRaw = await storage.beginTransaction('SlowActor:k-raw');
    await txRaw.setIdempotencyRecord!('raw-1', 'raw-value');
    await txRaw.commit();
    expect(await runtime.invoke(SlowActor, 'k-raw', 'count', [], { requestId: 'raw-1' })).toBe(
      'raw-value',
    );

    // 4. Deadline expiring while queued (lines 534-538) and idempotency committed while queued (lines 548-553)
    const blockingCall = runtime.invoke(SlowActor, 'k-queue', 'block', []);
    const queuedExpired = runtime.invoke(SlowActor, 'k-queue', 'count', [], {
      deadline: Date.now() + 20,
    });
    const queuedIdem = runtime.invoke(SlowActor, 'k-queue', 'count', [], {
      requestId: 'late-idem',
    });
    const queuedIdemWrapped = runtime.invoke(SlowActor, 'k-queue', 'count', [], {
      requestId: 'late-idem-wrapped',
    });

    // Wait past the queued deadline and commit the idempotency records before releasing the blocker
    await new Promise((r) => setTimeout(r, 40));
    const txLate = await storage.beginTransaction('SlowActor:k-queue');
    await txLate.setIdempotencyRecord!('late-idem', 'raw-from-queue-cache');
    await txLate.commit();
    const txLate2 = await storage.beginTransaction('SlowActor:k-queue');
    await txLate2.setIdempotencyRecord!('late-idem-wrapped', {
      result: 'wrapped-from-queue-cache',
      hasResult: true,
    });
    await txLate2.commit();

    releaseFirst();
    expect(await blockingCall).toBe('unblocked');
    await expect(queuedExpired).rejects.toThrow(ActorDeadlineExceededError);
    expect(await queuedIdem).toBe('raw-from-queue-cache');
    expect(await queuedIdemWrapped).toBe('wrapped-from-queue-cache');

    await runtime.clear();
  });

  it('covers autoAcquireOwnership=false ownership checks', async () => {
    const storage = new InMemoryActorStorage();
    const runtime = new ActorRuntime({
      storage,
      ownerId: 'node-A',
      autoAcquireOwnership: false,
    });
    class OwnedActor {
      ping() {
        return 'ok';
      }
    }
    runtime.register(OwnedActor);

    // Owned by node-B (active lease) -> ActorNotOwnerError (lines 568-575)
    await storage.acquireOwnership('OwnedActor:k1', 'node-B', { leaseTtlMs: 60_000 });
    await expect(runtime.invoke(OwnedActor, 'k1', 'ping', [])).rejects.toThrow(ActorNotOwnerError);

    // Owned by node-A -> succeeds using current.generation (line 578)
    await storage.acquireOwnership('OwnedActor:k2', 'node-A', { leaseTtlMs: 60_000 });
    expect(await runtime.invoke(OwnedActor, 'k2', 'ping', [])).toBe('ok');

    await runtime.clear();
  });

  it('covers onDeactivate errors in deactivate, reload, reset, and clear, plus inspect/listActors edge cases', async () => {
    const storage = new InMemoryActorStorage();
    (storage as any).dump = async () => {
      throw new Error('dump failed');
    };
    (storage as any).listPersistedActors = async () => {
      throw new Error('list failed');
    };

    const runtime = new ActorRuntime({ storage, namespace: 'ns1' });
    class FailingDeactivateActor {
      ping() {
        return 'ok';
      }
      async onDeactivate() {
        throw new Error('deactivate boom');
      }
    }
    runtime.register(FailingDeactivateActor);

    // deactivate with throwing onDeactivate (line 723)
    await runtime.invoke(FailingDeactivateActor, 'k1', 'ping', []);
    expect(await runtime.deactivate(FailingDeactivateActor, 'k1')).toBe(true);

    // reload with throwing onDeactivate (line 805)
    await runtime.invoke(FailingDeactivateActor, 'k2', 'ping', []);
    await runtime.reload();

    // reset({ all: true }) and reset({ actorName }) with throwing onDeactivate (lines 879, 883, 909-911)
    await runtime.invoke(FailingDeactivateActor, 'k3', 'ping', []);
    await runtime.reset({ actorName: 'FailingDeactivateActor', actorKey: 'k3' });

    await runtime.invoke(FailingDeactivateActor, 'k4', 'ping', []);
    await runtime.reset({ all: true });

    // inspect edge cases (lines 963, 968, 995)
    await runtime.invoke(FailingDeactivateActor, 'k5', 'ping', []);
    const insp = await runtime.inspect('ns1:FailingDeactivateActor:k5', '', { showState: true });
    expect(insp?.actorKey).toBe('k5');
    expect(insp?.state).toBeUndefined();

    // listActors namespace filter skip (line 1030) and listPersistedActors catch (line 1092)
    const filtered = await runtime.listActors({ namespace: 'other-ns' });
    expect(filtered).toEqual([]);

    // clear with throwing onDeactivate (line 1108)
    await runtime.clear();
  });
});
