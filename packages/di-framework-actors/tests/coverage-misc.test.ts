import { describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  ActorRpcDispatcher,
  RemoteActorClient,
  RuleBasedActorAuthorizationPolicy,
  StaleOwnerWriteError,
} from '../src/distributed';
import {
  ActorContext,
  ActorDevManager,
  ActorMailbox,
  ActorRuntime,
  InMemoryActorStorage,
  registerActorMigration,
  WasmSqliteActorStorage,
} from '../src/index';
import { ContractCounterActor, defineActorContractSuite } from '../src/testing';

describe('Coverage Gaps - Misc Modules', () => {
  it('ActorDevManager constructs default SqliteActorStorage and ActorRuntime when runtime is omitted', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-dev-mgr-cov-'));
    try {
      const mgr = new ActorDevManager({ baseDir: tmpDir, namespace: 'dev-ns' });
      expect(mgr.runtime).toBeInstanceOf(ActorRuntime);
      expect(mgr.namespace).toBe('dev-ns');
      await mgr.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('RuleBasedActorAuthorizationPolicy rejects disallowed actor types', () => {
    const policy = new RuleBasedActorAuthorizationPolicy({
      allowedActorTypes: ['AllowedActor'],
    });
    expect(() =>
      policy.authorize({
        requestId: 'r1',
        actorType: 'ForbiddenActor',
        actorKey: 'k1',
        method: 'ping',
        args: [],
        callerId: 'caller-1',
        namespace: 'ns1',
      }),
    ).toThrow("Actor type 'ForbiddenActor' is not authorized.");
  });

  it('RemoteActorClient handles negative maxRetries, namespaced proxy id, and symbol property access', async () => {
    const transport = {
      send: async () => ({ requestId: 'r', success: true }),
    };
    const client = new RemoteActorClient({ transport, maxRetries: -1 });

    await expect(client.invokeRemote('Counter', 'k1', 'ping', [])).rejects.toBeUndefined();

    const ref = client.get('Counter', 'k1', { namespace: 'tenant-a' });
    expect(ref.id).toBe('tenant-a:Counter:k1');
    const sym = Symbol('custom');
    expect((ref as any)[sym]).toBeUndefined();
  });

  it('ActorDispatcher handles missing fields, namespaced deadline exceeded, false policy return, and invocation errors', async () => {
    const runtime = new ActorRuntime();
    class ErrActor {
      failGeneric() {
        throw new Error('generic boom');
      }
      failStale() {
        throw new StaleOwnerWriteError('ErrActor:k1', 1, 2);
      }
      failNoName() {
        throw { message: 'nameless' };
      }
    }
    runtime.register(ErrActor);

    const dispatcher = new ActorRpcDispatcher({
      runtime,
      authorizationPolicy: {
        authorize: () => false,
      },
    });

    // Missing actorType/actorKey/method
    const missingRes = await dispatcher.dispatch({
      requestId: 'req-missing',
      actorType: '',
      actorKey: 'k1',
      method: 'ping',
      args: [],
    });
    expect(missingRes.success).toBe(false);
    expect(missingRes.error?.name).toBe('InvalidRequestError');

    // Namespaced deadline exceeded
    const expiredRes = await dispatcher.dispatch({
      requestId: 'req-expired',
      actorType: 'ErrActor',
      actorKey: 'k1',
      method: 'failGeneric',
      args: [],
      namespace: 'ns-exp',
      deadline: Date.now() - 1000,
    });
    expect(expiredRes.success).toBe(false);
    expect(expiredRes.error?.name).toBe('ActorDeadlineExceededError');
    expect(expiredRes.error?.message).toContain('ns-exp:ErrActor:k1');

    // Policy returns false
    const deniedRes = await dispatcher.dispatch({
      requestId: 'req-denied',
      actorType: 'ErrActor',
      actorKey: 'k1',
      method: 'failGeneric',
      args: [],
      callerId: 'u1',
      namespace: 'ns1',
    });
    expect(deniedRes.success).toBe(false);
    expect(deniedRes.error?.name).toBe('ActorAuthorizationError');

    // Dispatcher without rejecting policy to test catch block in dispatch
    const openDispatcher = new ActorRpcDispatcher(runtime);
    const genericErr = await openDispatcher.dispatch({
      requestId: 'req-generic',
      actorType: 'ErrActor',
      actorKey: 'k1',
      method: 'failGeneric',
      args: [],
    });
    expect(genericErr.success).toBe(false);
    expect(genericErr.error?.staleOwner).toBe(false);

    const staleErr = await openDispatcher.dispatch({
      requestId: 'req-stale',
      actorType: 'ErrActor',
      actorKey: 'k1',
      method: 'failStale',
      args: [],
    });
    expect(staleErr.success).toBe(false);
    expect(staleErr.error?.staleOwner).toBe(true);
    expect(staleErr.error?.ownerGeneration).toBe(1);
    expect(staleErr.error?.storageGeneration).toBe(2);

    const noNameErr = await openDispatcher.dispatch({
      requestId: 'req-noname',
      actorType: 'ErrActor',
      actorKey: 'k1',
      method: 'failNoName',
      args: [],
    });
    expect(noNameErr.success).toBe(false);
    expect(noNameErr.error?.name).toBe('ActorInvocationError');
  });

  it('registerActorMigration accepts string actor name and runActorMigrations handles repo registry errors', async () => {
    registerActorMigration('StringNamedMigrationActor', {
      version: '001',
      description: 'string registration',
      up: async () => {},
    });

    const { runActorMigrations } = await import('../src/migrations/runner');
    const origIter = Array.prototype[Symbol.iterator];
    let iterCalls = 0;
    const iterSpy = spyOn(Array.prototype, Symbol.iterator).mockImplementation(function (
      this: any,
    ) {
      iterCalls++;
      if (iterCalls === 2) {
        throw new Error('repo registry unavailable');
      }
      return origIter.call(this);
    });
    try {
      await runActorMigrations({
        actorType: 'NoMigrationsActor',
        actorKey: 'k1',
        compositeId: 'NoMigrationsActor:k1',
        storage: new InMemoryActorStorage(),
      });
    } finally {
      iterSpy.mockRestore();
    }
  });

  it('ActorContext returns undefined database when storage lacks getDatabase and supports constructor parameter decorator', () => {
    const ctx = new ActorContext({
      actorId: 'Test:k1',
      actorKey: 'k1',
      actorType: 'Test',
      storage: {
        get: async () => undefined,
        set: async () => {},
        delete: async () => false,
        has: async () => false,
        keys: async () => [],
        clear: async () => {},
        entries: async () => [],
        commit: async () => {},
        rollback: async () => {},
      },
      actors: {} as any,
    });
    expect(ctx.database).toBeUndefined();

    // Constructor parameter decorator (propertyKey === undefined, parameterIndex === 0)
    class CtorDecorated {
      constructor(public ctx?: ActorContext) {}
    }
    ActorContext()(CtorDecorated, undefined, 0);
  });

  it('ActorMailbox supports numeric constructor overload, handles internal task errors and failPending reject errors', async () => {
    const mb = new ActorMailbox(5, 'actor-num');
    expect(mb.queueLength).toBe(0);

    // Trigger catch in processQueue (line 84) and failPending (line 139) via internal queue
    const internalQueue = (mb as any).queue as Array<{
      task: () => Promise<void>;
      reject: (e: Error) => void;
    }>;
    internalQueue.push({
      task: async () => {
        throw new Error('raw task throw');
      },
      reject: () => {},
    });
    await (mb as any).processQueue();

    internalQueue.push({
      task: async () => {},
      reject: () => {
        throw new Error('reject threw');
      },
    });
    expect(mb.failPending(new Error('cancel'))).toBe(1);
  });

  it('acquireActorLock handles EPERM in isPidAlive, non-EEXIST openSync errors, and corrupt lock on release', async () => {
    const { acquireActorLock } = await import('../src/storage/lock');
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'actor-lock-cov-'));
    try {
      // 1. EPERM in isPidAlive (line 43)
      const lockTarget1 = path.join(tmpDir, 'eperm.db');
      fs.writeFileSync(`${lockTarget1}.lock`, JSON.stringify({ pid: 999999, actorId: 'a1' }));
      const killSpy = spyOn(process, 'kill').mockImplementation(() => {
        const err: any = new Error('EPERM');
        err.code = 'EPERM';
        throw err;
      });
      try {
        await expect(acquireActorLock(lockTarget1, 'a1')).rejects.toThrow();
      } finally {
        killSpy.mockRestore();
      }

      // 2. Non-EEXIST error in openSync (line 99)
      const lockTarget2 = path.join(tmpDir, 'eacces.db');
      const openSpy = spyOn(fs, 'openSync').mockImplementation(() => {
        const err: any = new Error('EACCES');
        err.code = 'EACCES';
        throw err;
      });
      try {
        await expect(acquireActorLock(lockTarget2, 'a2')).rejects.toThrow('EACCES');
      } finally {
        openSpy.mockRestore();
      }

      // 3. Corrupt JSON on release (line 156)
      const lockTarget3 = path.join(tmpDir, 'corrupt-release.db');
      const release = await acquireActorLock(lockTarget3, 'a3');
      fs.writeFileSync(`${lockTarget3}.lock`, '{not-valid-json');
      await release();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('InMemoryActorStorage falls back to JSON clone when structuredClone fails', async () => {
    const storage = new InMemoryActorStorage();
    // Object with a function cannot be structuredCloned, so JSON.parse(JSON.stringify(...)) fallback runs
    await storage.set('a1', 'k1', { a: 1, fn: () => {} });
    const val = await storage.get<{ a: number }>('a1', 'k1');
    expect(val).toEqual({ a: 1 });
  });

  it('WasmSqliteActorStorage covers cloneValue fallback, tx.has branches, and error-path cleanups', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wasm-sqlite-cov-'));
    try {
      // 1. cloneValue fallback & tx.has branches (lines 33-34, 259-261)
      const memStore = new Map<string, string>();
      const storage = new WasmSqliteActorStorage({
        inMemory: true,
        openDatabase: async () =>
          ({
            exec: async () => {},
            run: async (sql: string, params: any[] = []) => {
              if (sql.includes('INSERT') && sql.includes('_actor_state')) {
                memStore.set(params[0], params[1]);
              }
              return { changes: 1 };
            },
            first: async (sql: string, params: any[] = []) => {
              if (sql.includes('_actor_state') && memStore.has(params[0])) {
                return { key: params[0], value: memStore.get(params[0]) };
              }
              return undefined;
            },
            all: async () => [],
            close: async () => {},
          }) as any,
      });
      await storage.set('a1', 'persisted', { v: 1 });
      const tx = await storage.beginTransaction('a1');
      await tx.set('staged', { a: 1, fn: () => {} });
      expect(await tx.has('staged')).toBe(true);
      expect(await tx.has('persisted')).toBe(true);
      await tx.clear();
      expect(await tx.has('persisted')).toBe(false);
      await tx.rollback();
      await storage.close();

      // 2. mkdirSync catch (line 449) & closeConnection catch (line 487)
      const mkdirSpy = spyOn(fs, 'mkdirSync').mockImplementation(() => {
        throw new Error('mkdir failed');
      });
      const fakeDbCloseThrows = {
        exec: async () => {},
        run: async () => ({ changes: 1 }),
        first: async () => undefined,
        all: async () => [],
        close: async () => {
          throw new Error('close failed');
        },
      };
      const storage2 = new WasmSqliteActorStorage({
        baseDir: tmpDir,
        openDatabase: async () => fakeDbCloseThrows as any,
      });
      try {
        await storage2.get('a2', 'k');
      } finally {
        mkdirSpy.mockRestore();
      }
      await storage2.close();

      // 3. openConnection init error with db.close throwing (line 468)
      const storage3 = new WasmSqliteActorStorage({
        inMemory: true,
        openDatabase: async () =>
          ({
            exec: async () => {
              throw new Error('pragma failed');
            },
            close: async () => {
              throw new Error('close on init error failed');
            },
          }) as any,
      });
      await expect(storage3.get('a3', 'k')).rejects.toThrow('pragma failed');
      await storage3.close();

      // 4. openConnection closed during open with db.close throwing (line 475)
      let resolveOpen!: (db: any) => void;
      const storage4 = new WasmSqliteActorStorage({
        inMemory: true,
        openDatabase: () =>
          new Promise((res) => {
            resolveOpen = res;
          }),
      });
      const pendingGet = storage4.get('a4', 'k');
      const closing = storage4.close();
      resolveOpen({
        exec: async () => {},
        run: async () => ({ changes: 1 }),
        first: async () => undefined,
        all: async () => [],
        close: async () => {
          throw new Error('close after closed failed');
        },
      });
      await expect(pendingGet).rejects.toThrow('WasmSqliteActorStorage has already been closed.');
      await closing;

      // 5. tx.commit ROLLBACK catch (line 341) and acquireOwnership ROLLBACK catch (line 650)
      let failExec = false;
      const storage5 = new WasmSqliteActorStorage({
        inMemory: true,
        openDatabase: async () =>
          ({
            exec: async (sql: string) => {
              if (failExec && (sql === 'COMMIT;' || sql === 'ROLLBACK;')) {
                throw new Error(`exec failed: ${sql}`);
              }
            },
            run: async () => ({ changes: 1 }),
            first: async () => undefined,
            all: async () => [],
            close: async () => {},
          }) as any,
      });
      const tx5 = await storage5.beginTransaction('a5');
      await tx5.set('k', 'v');
      failExec = true;
      await expect(tx5.commit()).rejects.toThrow('exec failed');
      await expect(
        storage5.acquireOwnership('a5', 'owner-1', { leaseTtlMs: 1000 }),
      ).rejects.toThrow('exec failed');
      await storage5.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// Cover src/testing/contract.ts lines 159-160 (failing migration error without 'Migration failed intentionally')
defineActorContractSuite({
  name: 'ContractSuite Custom Migration Error Message',
  createAdapter: async () => {
    const storage = new InMemoryActorStorage();
    let runtime = new ActorRuntime({ storage });
    runtime.register(ContractCounterActor);
    return {
      invoke: async (actorType, actorKey, method, args = []) => {
        if (actorType === 'ContractFailingMigrationActor') {
          throw new Error('ContractFailingMigrationActor failed during boot');
        }
        return runtime.invoke(actorType, actorKey, method, args);
      },
      restart: async () => {
        runtime = new ActorRuntime({ storage });
        runtime.register(ContractCounterActor);
      },
    };
  },
});
