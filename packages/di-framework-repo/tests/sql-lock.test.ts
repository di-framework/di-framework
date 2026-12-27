import { describe, expect, test } from 'bun:test';
import { AsyncResource } from 'node:async_hooks';
import {
  AsyncMutex,
  contextLock,
  createSqlDatabase,
  guardedStatements,
  leaseGuard,
  type SqlDatabase,
  type SqlGuard,
  type SqlLease,
} from '../src/index';
import { startWorker, withTimeout } from './async-context';

/** A promise the test opens by hand, so interleavings do not depend on timers. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Resolves with the error `promise` rejects with, without blocking the test. */
function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => undefined,
    (error) => error,
  );
}

/**
 * A `SqlDatabase` over an async driver. `log` records each statement when it
 * reaches the driver. `hold(sql)` keeps the next `sql` in flight until the test
 * releases it, then logs `<sql> done` and optionally fails it.
 */
function asyncDatabase() {
  const log: string[] = [];
  const held = new Map<string, { reached: () => void; release: Promise<void>; error?: Error }>();
  const dispatch = async (sql: string) => {
    log.push(sql);
    const hold = held.get(sql);
    if (!hold) return;
    held.delete(sql);
    hold.reached();
    await hold.release;
    log.push(`${sql} done`);
    if (hold.error) throw hold.error;
  };
  const db = createSqlDatabase({
    run: async (sql) => {
      await dispatch(sql);
      return { changes: 1 };
    },
    query: async (sql) => {
      await dispatch(sql);
      return [];
    },
    exec: dispatch,
  });
  const hold = (sql: string, error?: Error) => {
    const reached = gate();
    const release = gate();
    held.set(sql, { reached: reached.open, release: release.opened, error });
    return { reached: reached.opened, release: release.open };
  };
  return { db, log, hold };
}

describe('createSqlDatabase ends the transaction lease before COMMIT/ROLLBACK (#547)', () => {
  test('a view statement issued while COMMIT is in flight runs after the transaction, in lock order', async () => {
    const { db, log, hold } = asyncDatabase();
    const commit = hold('COMMIT');
    let view!: SqlDatabase;
    const tx = db.transaction(async (t) => {
      view = t;
      await t.run('IN TX');
    });
    await commit.reached;
    const queued = db.run('QUEUED');
    const late = view.run('LATE');
    const lateTx = view.transaction(async (t) => t.query('LATE TX'));
    // Nothing reaches the connection between COMMIT and the end of the lock.
    expect(log).toEqual(['BEGIN IMMEDIATE', 'IN TX', 'COMMIT']);
    commit.release();
    await withTimeout(Promise.all([tx, queued, late, lateTx]));
    expect(log.slice(3)).toEqual([
      'COMMIT done',
      'QUEUED',
      'LATE',
      'BEGIN IMMEDIATE',
      'LATE TX',
      'COMMIT',
    ]);
  });

  test('the outer handle, called from the transaction context while COMMIT is in flight, waits for the lock', async () => {
    const { db, log, hold } = asyncDatabase();
    const commit = hold('COMMIT');
    let context!: AsyncResource;
    const tx = db.transaction(async (t) => {
      // Continuations of the callback (an unawaited task, a timer) run here.
      context = new AsyncResource('transaction context');
      await t.run('IN TX');
    });
    await commit.reached;
    const queued = db.run('QUEUED');
    const late = context.runInAsyncScope(() => db.run('LATE'));
    const lateTx = context.runInAsyncScope(() => db.transaction(async (t) => t.run('LATE TX')));
    expect(log).toEqual(['BEGIN IMMEDIATE', 'IN TX', 'COMMIT']);
    commit.release();
    await withTimeout(Promise.all([tx, queued, late, lateTx]));
    expect(log.slice(3)).toEqual([
      'COMMIT done',
      'QUEUED',
      'LATE',
      'BEGIN IMMEDIATE',
      'LATE TX',
      'COMMIT',
    ]);
  });

  test('statements issued while ROLLBACK is in flight run after it', async () => {
    const { db, log, hold } = asyncDatabase();
    const rollback = hold('ROLLBACK');
    const failed = gate();
    let view!: SqlDatabase;
    let context!: AsyncResource;
    const tx = db.transaction(async (t) => {
      view = t;
      context = new AsyncResource('transaction context');
      await t.run('IN TX');
      failed.open();
      throw new Error('drop it');
    });
    const outcome = rejection(tx);
    await failed.opened;
    await rollback.reached;
    const fromView = view.run('LATE VIEW');
    const fromContext = context.runInAsyncScope(() => db.run('LATE OUTER'));
    expect(log).toEqual(['BEGIN IMMEDIATE', 'IN TX', 'ROLLBACK']);
    rollback.release();
    await withTimeout(Promise.all([outcome, fromView, fromContext]));
    expect(await outcome).toEqual(new Error('drop it'));
    expect(log.slice(3)).toEqual(['ROLLBACK done', 'LATE VIEW', 'LATE OUTER']);
  });

  test('a failed COMMIT rolls back; late statements wait for the ROLLBACK and the handle stays usable', async () => {
    const { db, log, hold } = asyncDatabase();
    const commit = hold('COMMIT', new Error('commit failed'));
    const rollback = hold('ROLLBACK');
    let view!: SqlDatabase;
    const tx = db.transaction(async (t) => {
      view = t;
      await t.run('IN TX');
    });
    const outcome = rejection(tx);
    await commit.reached;
    const duringCommit = view.run('DURING COMMIT');
    commit.release();
    await rollback.reached;
    const duringRollback = view.run('DURING ROLLBACK');
    expect(log).toEqual(['BEGIN IMMEDIATE', 'IN TX', 'COMMIT', 'COMMIT done', 'ROLLBACK']);
    rollback.release();
    await withTimeout(Promise.all([outcome, duringCommit, duringRollback]));
    expect(await outcome).toEqual(new Error('commit failed'));
    expect(log.slice(5)).toEqual(['ROLLBACK done', 'DURING COMMIT', 'DURING ROLLBACK']);
    await withTimeout(db.transaction(async (t) => t.run('NEXT')));
    expect(log.slice(8)).toEqual(['BEGIN IMMEDIATE', 'NEXT', 'COMMIT']);
  });

  test('a failed ROLLBACK keeps the original error and releases the lock', async () => {
    const { db, log, hold } = asyncDatabase();
    const rollback = hold('ROLLBACK', new Error('rollback failed'));
    let view!: SqlDatabase;
    const tx = db.transaction(async (t) => {
      view = t;
      throw new Error('original');
    });
    const outcome = rejection(tx);
    await rollback.reached;
    const late = view.run('LATE');
    rollback.release();
    await withTimeout(Promise.all([outcome, late]));
    expect(await outcome).toEqual(new Error('original'));
    expect(log).toEqual(['BEGIN IMMEDIATE', 'ROLLBACK', 'ROLLBACK done', 'LATE']);
  });

  test('a failed BEGIN surfaces its error and releases the lock', async () => {
    const { db, log, hold } = asyncDatabase();
    const begin = hold('BEGIN IMMEDIATE', new Error('begin failed'));
    let entered = false;
    const tx = db.transaction(async () => {
      entered = true;
    });
    const outcome = rejection(tx);
    await begin.reached;
    const queued = db.run('QUEUED');
    begin.release();
    await withTimeout(Promise.all([outcome, queued]));
    expect(await outcome).toEqual(new Error('begin failed'));
    expect(entered).toBe(false);
    expect(log).toEqual(['BEGIN IMMEDIATE', 'BEGIN IMMEDIATE done', 'QUEUED']);
  });

  test('a statement the callback started but did not await reaches the driver before COMMIT', async () => {
    const { db, log, hold } = asyncDatabase();
    const slow = hold('UNAWAITED');
    let pending!: Promise<unknown>;
    const tx = db.transaction(async (t) => {
      pending = t.run('UNAWAITED');
    });
    await slow.reached;
    await withTimeout(tx);
    expect(log).toEqual(['BEGIN IMMEDIATE', 'UNAWAITED', 'COMMIT']);
    slow.release();
    await withTimeout(pending);
  });

  test('a nested transaction that ends leaves the outer transaction joinable', async () => {
    const { db, log } = asyncDatabase();
    const worker = startWorker();
    await withTimeout(
      db.transaction(async (t) => {
        await t.transaction(async (nested) => nested.run('NESTED'));
        await t.run('AFTER NESTED');
        await expect(
          db.transaction(async (nested) => {
            await nested.run('FAILED NESTED');
            throw new Error('nested failed');
          }),
        ).rejects.toThrow('nested failed');
        await worker.run(() => t.transaction(async (nested) => nested.run('NESTED ON WORKER')));
        await db.run('OUTER HANDLE');
      }),
    );
    await worker.stop();
    expect(log).toEqual([
      'BEGIN IMMEDIATE',
      'NESTED',
      'AFTER NESTED',
      'FAILED NESTED',
      'NESTED ON WORKER',
      'OUTER HANDLE',
      'COMMIT',
    ]);
  });

  test('a view kept past its transaction does not join the next one from another context', async () => {
    const { db, log } = asyncDatabase();
    let kept!: SqlDatabase;
    await db.transaction(async (t) => {
      kept = t;
      await t.run('FIRST');
    });
    await kept.run('REUSED');
    const entered = gate();
    const proceed = gate();
    const second = db.transaction(async (t) => {
      await t.run('SECOND');
      entered.open();
      await proceed.opened;
    });
    await entered.opened;
    const stale = kept.run('STALE');
    const staleTx = kept.transaction(async (t) => t.run('STALE TX'));
    expect(log.slice(3)).toEqual(['REUSED', 'BEGIN IMMEDIATE', 'SECOND']);
    proceed.open();
    await withTimeout(Promise.all([second, stale, staleTx]));
    expect(log.slice(6)).toEqual(['COMMIT', 'STALE', 'BEGIN IMMEDIATE', 'STALE TX', 'COMMIT']);
  });
});

describe('contextLock hands the holder its lease', () => {
  test('clearing the lease makes the holder context wait for the lock', async () => {
    const locked = contextLock(new AsyncMutex());
    const order: string[] = [];
    const closing = gate();
    const close = gate();
    let late!: Promise<unknown>;
    const holder = locked(async (lease) => {
      expect(lease.active).toBe(true);
      await locked(async (joined) => {
        // A call that joins sees the lease of the hold it runs under.
        expect(joined).toBe(lease);
        order.push('joined');
      });
      lease.active = false;
      late = locked(async () => {
        order.push('late');
      });
      closing.open();
      await close.opened;
      order.push('closed');
    });
    await closing.opened;
    expect(order).toEqual(['joined']);
    close.open();
    await withTimeout(Promise.all([holder, late]));
    expect(order).toEqual(['joined', 'closed', 'late']);
  });

  test('still composes as a plain SqlGuard and clears the lease on release', async () => {
    const locked: SqlGuard = contextLock(new AsyncMutex());
    let seen!: SqlLease;
    await contextLock(new AsyncMutex())(async (lease) => {
      seen = lease;
    });
    expect(seen.active).toBe(false);
    const view = guardedStatements(leaseGuard({ active: false }, locked), {
      run: async () => ({ changes: 1 }),
      query: async () => [],
      first: async () => null,
      exec: async () => {},
    });
    expect(await view.run('x')).toEqual({ changes: 1 });
  });
});
