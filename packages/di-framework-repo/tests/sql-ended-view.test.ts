/**
 * Regression tests for #544: a nested (savepoint) view used after it has
 * ended, from an unrelated async context, while the outer transaction is open
 * and awaiting it, must not wait for the mutex the outer transaction holds.
 */
import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { AsyncResource } from 'node:async_hooks';
import {
  AsyncMutex,
  contextLock,
  guardedStatements,
  leaseGuard,
  SQL_DATABASE_BRAND,
  type SqlDatabase,
  type SqlGuard,
  type SqlLease,
  type SqlRow,
  type SqlStatementCalls,
  wrapBunSqliteDatabase,
} from '../src/index';
import { withTimeout } from './async-context';

const labels = async (db: SqlDatabase) =>
  (await db.query<{ label: string }>('SELECT label FROM t ORDER BY rowid')).map((r) => r.label);

describe('createSqlDatabase: an ended nested view used from another context (#544)', () => {
  test('run and transaction join the open outer transaction instead of hanging', async () => {
    const db = wrapBunSqliteDatabase(new Database(':memory:'));
    await db.exec('CREATE TABLE t (label TEXT)');
    // Created before any transaction: it carries no transaction context.
    const unrelated = new AsyncResource('unrelated');
    let ended!: SqlDatabase;
    const outer = db.transaction(async (tx) => {
      await tx.transaction(async (nested) => {
        ended = nested;
        await nested.run('INSERT INTO t VALUES (?)', ['nested']);
      });
      await unrelated.runInAsyncScope(() => ended.run('INSERT INTO t VALUES (?)', ['late run']));
      await unrelated.runInAsyncScope(() =>
        ended.transaction(async (late) => late.run('INSERT INTO t VALUES (?)', ['late tx'])),
      );
      expect(await labels(tx)).toEqual(['nested', 'late run', 'late tx']);
      throw new Error('roll everything back');
    });
    await expect(withTimeout(outer)).rejects.toThrow('roll everything back');
    // The late statements ran inside the outer transaction, and the handle is not wedged.
    expect(await withTimeout(labels(db))).toEqual([]);
    await db.close?.();
  });
});

/**
 * A savepoint-nesting adapter assembled from the exported lock, the way an
 * out-of-tree adapter package builds one. `endedViewFallsBackTo` selects what
 * a savepoint view does once its savepoint has ended: defer to the parent
 * scope (the supported composition) or take the root lock (the #544 bug).
 */
function savepointDatabase(raw: Database, endedViewFallsBackTo: 'parent' | 'lock'): SqlDatabase {
  const locked = contextLock(new AsyncMutex());
  const calls: SqlStatementCalls = {
    run: async (sql, params) => ({ changes: raw.query(sql).run(...(params as never[])).changes }),
    query: async (sql, params) => raw.query(sql).all(...(params as never[])) as SqlRow[],
    first: async (sql, params) => (raw.query(sql).get(...(params as never[])) as SqlRow) ?? null,
    exec: async (sql) => {
      raw.exec(sql);
    },
  };
  interface Scope {
    readonly lease: SqlLease;
    readonly guard: SqlGuard;
    readonly view: SqlDatabase;
  }
  let savepoints = 0;

  const enter = async <T>(
    scope: Scope,
    fn: (db: SqlDatabase) => Promise<T>,
    [open, close, undo]: [string, string, string],
  ): Promise<T> => {
    await calls.exec(open);
    try {
      const result = await fn(scope.view);
      scope.lease.active = false;
      await calls.exec(close);
      return result;
    } catch (error) {
      scope.lease.active = false;
      await calls.exec(undo);
      throw error;
    }
  };

  const createScope = (parent?: Scope): Scope => {
    const lease: SqlLease = { active: true };
    const guard = leaseGuard(
      lease,
      parent && endedViewFallsBackTo === 'parent' ? parent.guard : locked,
    );
    const scope: Scope = {
      lease,
      guard,
      view: {
        [SQL_DATABASE_BRAND]: true,
        ...guardedStatements(guard, calls),
        transaction: (fn) => {
          if (lease.active) {
            const name = `sp_${++savepoints}`;
            return enter(createScope(scope), fn, [
              `SAVEPOINT ${name}`,
              `RELEASE ${name}`,
              `ROLLBACK TO ${name}; RELEASE ${name}`,
            ]);
          }
          return parent && endedViewFallsBackTo === 'parent'
            ? parent.view.transaction(fn)
            : database.transaction(fn);
        },
      } as SqlDatabase,
    };
    return scope;
  };

  const database = {
    [SQL_DATABASE_BRAND]: true,
    ...guardedStatements(locked, calls),
    transaction: (fn) => locked(() => enter(createScope(), fn, ['BEGIN', 'COMMIT', 'ROLLBACK'])),
  } as SqlDatabase;
  return database;
}

describe('leaseGuard chained to the parent scope: an ended savepoint view (#544)', () => {
  const open = async (fallback: 'parent' | 'lock') => {
    const db = savepointDatabase(new Database(':memory:'), fallback);
    await db.exec('CREATE TABLE t (label TEXT)');
    return db;
  };

  /** Runs `use` on a savepoint view after its savepoint was released, from an unrelated context. */
  const useEndedSavepointView = (db: SqlDatabase, use: (spv: SqlDatabase) => Promise<unknown>) => {
    const unrelated = new AsyncResource('unrelated');
    return db.transaction(async (tx) => {
      let spv!: SqlDatabase;
      await tx.transaction(async (savepoint) => {
        spv = savepoint;
        await savepoint.run('INSERT INTO t VALUES (?)', ['in savepoint']);
      });
      await unrelated.runInAsyncScope(() => use(spv));
      return labels(tx);
    });
  };

  test('HZ1: spv.run joins the open outer transaction', async () => {
    const db = await open('parent');
    const seen = await withTimeout(
      useEndedSavepointView(db, (spv) => spv.run('INSERT INTO t VALUES (?)', ['late run'])),
    );
    expect(seen).toEqual(['in savepoint', 'late run']);
    expect(await withTimeout(labels(db))).toEqual(['in savepoint', 'late run']);
  });

  test('HZ2: spv.transaction opens a savepoint on the open outer transaction', async () => {
    const db = await open('parent');
    const seen = await withTimeout(
      useEndedSavepointView(db, async (spv) => {
        await spv.transaction((late) => late.run('INSERT INTO t VALUES (?)', ['late tx']));
        // A failing late savepoint rolls back on its own; the outer transaction goes on.
        await expect(
          spv.transaction(async (late) => {
            await late.run('INSERT INTO t VALUES (?)', ['dropped']);
            throw new Error('drop late savepoint');
          }),
        ).rejects.toThrow('drop late savepoint');
      }),
    );
    expect(seen).toEqual(['in savepoint', 'late tx']);
    expect(await withTimeout(labels(db))).toEqual(['in savepoint', 'late tx']);
  });

  test('control: falling back to the root lock is the hang the issue describes', async () => {
    for (const use of [
      (spv: SqlDatabase) => spv.run('INSERT INTO t VALUES (?)', ['late run']),
      (spv: SqlDatabase) => spv.transaction(async () => {}),
    ]) {
      const db = await open('lock');
      await expect(withTimeout(useEndedSavepointView(db, use), 100)).rejects.toThrow('deadlock');
    }
  });
});
