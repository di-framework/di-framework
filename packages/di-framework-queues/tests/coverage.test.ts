import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ContainerQueueDispatcher } from '../src/dispatcher.ts';
import {
  InMemoryQueueBackend,
  QueueHandler,
  QueueWorker,
  queueRegistry,
  SqliteQueueBackend,
} from '../src/index.ts';

describe('queues edge-case coverage', () => {
  afterEach(() => {
    queueRegistry.clear();
  });

  describe('InMemoryQueueBackend', () => {
    it('supports explicit retryAfterMs, dead-letter recovery, status filters, and step edge cases', async () => {
      const backend = new InMemoryQueueBackend();

      // fail with explicit retryAfterMs
      const j1 = await backend.enqueue('q1', { n: 1 }, { maxRetries: 2 });
      await backend.dequeue('q1');
      await backend.fail('q1', j1.id, new Error('boom'), 500);
      const afterFail = await backend.getJob('q1', j1.id);
      expect(afterFail?.status).toBe('pending');
      expect(afterFail?.availableAt).toBe(afterFail!.failedAt! + 500);

      // recoverUnacknowledged transitions to dead-letter when attempts >= maxRetries
      const j2 = await backend.enqueue('q2', { n: 2 }, { maxRetries: 1 });
      await backend.dequeue('q2', 10);
      backend.advanceTime(20);
      const recovered = await backend.recoverUnacknowledged('q2');
      expect(recovered).toBe(1);
      expect((await backend.getJob('q2', j2.id))?.status).toBe('dead-letter');

      // listJobs with string and array status filters
      const pendingOnly = await backend.listJobs('q1', { status: 'pending' });
      expect(pendingOnly).toHaveLength(1);
      const multiStatus = await backend.listJobs('q2', { status: ['pending', 'dead-letter'] });
      expect(multiStatus).toHaveLength(1);

      // step without handler or executor throws
      await expect(backend.step()).rejects.toThrow(/requires a handler or registered executor/);

      // step without queueName discovers pending queues and records handler failure
      const j3 = await backend.enqueue('q3', { n: 3 }, { maxRetries: 1 });
      const stepped = await backend.step(undefined, async () => {
        throw new Error('handler failed');
      });
      expect(stepped).toBe(true);
      expect((await backend.getJob('q3', j3.id))?.status).toBe('dead-letter');
    });
  });

  describe('SqliteQueueBackend', () => {
    it('accepts Database instance, db-like object, handles PRAGMA and mkdirSync errors, dead-letter recovery, and listJobs filters', async () => {
      // Passing an existing Database instance
      const rawDb = new Database(':memory:');
      const backendFromDb = new SqliteQueueBackend(rawDb);
      expect(backendFromDb.getDatabase()).toBe(rawDb);

      // recoverUnacknowledged -> dead-letter when attempts >= max_retries
      const j1 = await backendFromDb.enqueue('q1', { n: 1 }, { maxRetries: 1 });
      await backendFromDb.dequeue('q1', -10);
      const recovered = await backendFromDb.recoverUnacknowledged('q1');
      expect(recovered).toBe(1);
      expect((await backendFromDb.getJob('q1', j1.id))?.status).toBe('dead-letter');

      // listJobs with array status, string status, limit+offset, and offset-only
      await backendFromDb.enqueue('q1', { n: 2 });
      await backendFromDb.enqueue('q1', { n: 3 });
      expect(
        await backendFromDb.listJobs('q1', { status: ['pending', 'dead-letter'] }),
      ).toHaveLength(3);
      expect(await backendFromDb.listJobs('q1', { status: 'pending' })).toHaveLength(2);
      expect(await backendFromDb.listJobs('q1', { limit: 1, offset: 1 })).toHaveLength(1);
      expect(await backendFromDb.listJobs('q1', { offset: 1 })).toHaveLength(2);

      // Passing a duck-typed db object with exec that throws on PRAGMA
      const realDb = new Database(':memory:');
      const duckDb = {
        exec(sql: string) {
          if (sql.startsWith('PRAGMA')) throw new Error('pragma unsupported');
          return realDb.exec(sql);
        },
        prepare: realDb.prepare.bind(realDb),
        transaction: realDb.transaction.bind(realDb),
        close: realDb.close.bind(realDb),
      };
      const backendFromDuck = new SqliteQueueBackend(duckDb as any);
      expect(backendFromDuck.getDatabase()).toBe(duckDb as any);
      realDb.close();

      // Trigger mkdirSync catch when parent path is an existing file
      const dir = mkdtempSync(join(tmpdir(), 'di-queues-cov-'));
      try {
        const blockerFile = join(dir, 'not-a-dir');
        writeFileSync(blockerFile, 'x');
        expect(() => new SqliteQueueBackend(join(blockerFile, 'db.sqlite'))).toThrow();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('QueueDispatcher', () => {
    it('covers name-based container.has, missing handler, container without register, and missing method', async () => {
      const dummyJob: any = {
        id: 'j1',
        queueName: 'missing-q',
        payload: {},
        attempts: 1,
        maxRetries: 1,
        enqueuedAt: Date.now(),
      };

      // No handler registered
      const minimalContainer = {
        resolve() {
          throw new Error('not found');
        },
      };
      const dispatcher = new ContainerQueueDispatcher(minimalContainer as any);
      await expect(dispatcher.dispatch(dummyJob)).rejects.toThrow(/No @QueueHandler registered/);

      // Multiple handlers, matched by targetClass.name via container.has
      class FirstHandler {
        @QueueHandler('multi-q')
        async handle() {
          return 'first';
        }
      }
      class SecondHandler {
        @QueueHandler('multi-q')
        async handle() {
          return 'second';
        }
      }
      let invoked = '';
      const nameContainer = {
        has(token: any) {
          return token === 'SecondHandler';
        },
        resolve(token: any) {
          if (token === SecondHandler || token === 'SecondHandler') {
            return {
              handle() {
                invoked = 'second';
              },
            };
          }
          throw new Error('not found');
        },
      };
      const multiDispatcher = new ContainerQueueDispatcher(nameContainer as any);
      await multiDispatcher.dispatch({ ...dummyJob, queueName: 'multi-q' });
      expect(invoked).toBe('second');
      void FirstHandler;

      // Fallback to new targetClass() when container has no register()
      let fallbackCalled = false;
      class FallbackHandler {
        @QueueHandler('fallback-q')
        async handle() {
          fallbackCalled = true;
        }
      }
      void FallbackHandler;
      await dispatcher.dispatch({ ...dummyJob, queueName: 'fallback-q' });
      expect(fallbackCalled).toBe(true);

      // Resolved instance missing method
      const brokenContainer = {
        resolve() {
          return {};
        },
      };
      const brokenDispatcher = new ContainerQueueDispatcher(brokenContainer as any);
      await expect(
        brokenDispatcher.dispatch({ ...dummyJob, queueName: 'fallback-q' }),
      ).rejects.toThrow(/has no method/);
    });
  });

  describe('QueueWorker', () => {
    it('registers declared queues on start and tolerates initial recovery, periodic recovery, and dequeue errors', async () => {
      class DeclaredHandler {
        @QueueHandler('auto-q')
        async handle() {}
      }
      void DeclaredHandler;

      let recoveryCalls = 0;
      let dequeueCalls = 0;
      const flakyBackend: any = {
        async recoverUnacknowledged() {
          recoveryCalls += 1;
          throw new Error('recovery failed');
        },
        async dequeue() {
          dequeueCalls += 1;
          throw new Error('dequeue failed');
        },
      };

      const worker = new QueueWorker(flakyBackend, undefined, {
        pollIntervalMs: 10,
        recoveryIntervalMs: 10,
      });

      await worker.start();
      await new Promise((r) => setTimeout(r, 35));
      await worker.stop();

      expect(recoveryCalls).toBeGreaterThanOrEqual(2);
      expect(dequeueCalls).toBeGreaterThanOrEqual(1);
    });
  });
});
