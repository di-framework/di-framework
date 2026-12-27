import { describe, expect, it, spyOn } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ActorOwnershipConflictError, SqliteActorStorage } from '../src/index';

describe('Coverage Gaps - SqliteActorStorage', () => {
  it('covers cloneValue fallback, transaction get/has branches, and commit ROLLBACK catch', async () => {
    const storage = new SqliteActorStorage({ inMemory: true });
    await storage.set('a1', 'k1', { v: 1 });
    await storage.set('a1', 'k2', { v: 2 });

    const tx = await storage.beginTransaction('a1');
    // cloneValue fallback (lines 21-22)
    await tx.set('fnObj', { a: 1, fn: () => {} });
    // tx.has on stagedSets (line 176)
    expect(await tx.has('fnObj')).toBe(true);
    // tx.get on stagedDeletes (line 139)
    await tx.delete('k1');
    expect(await tx.get('k1')).toBeUndefined();
    // tx.get on clearAllStaged (line 145)
    await tx.clear();
    expect(await tx.get('k2')).toBeUndefined();
    await tx.rollback();

    // tx.commit ROLLBACK catch (line 279)
    const tx2 = await storage.beginTransaction('a1');
    const db = tx2.getDatabase!();
    const origRun = db.run.bind(db);
    (db as any).run = (sql: string) => {
      if (sql === 'COMMIT;' || sql === 'ROLLBACK;') {
        throw new Error(`run failed: ${sql}`);
      }
      return origRun(sql);
    };
    await tx2.set('x', 1);
    await expect(tx2.commit()).rejects.toThrow('run failed: COMMIT;');
    (db as any).run = origRun;

    await storage.close();
  });

  it('covers mkdirSync with fileLocking=false, busy retry, closeConnection catches, and close() catches', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-cov-'));
    try {
      // 1. fileLocking: false creates dir at line 405
      const storage = new SqliteActorStorage({
        baseDir: path.join(tmpDir, 'nested'),
        fileLocking: false,
      });
      await storage.set('ns:Actor:k1', 'x', 1);

      // Trigger closeConnection catches (lines 491, 496)
      const conn = (storage as any).connections.get('ns:Actor:k1');
      conn.db.close = () => {
        throw new Error('db close boom');
      };
      conn.releaseLock = async () => {
        throw new Error('lock release boom');
      };
      await storage.closeActor('ns:Actor:k1');
      await storage.close();

      // 2. openConnection busy retry (lines 453-457) and non-busy error with db.close throwing (line 464)
      const { Database } = await import('bun:sqlite');
      let busyOnce = true;
      const origRun = Database.prototype.run;
      const origClose = Database.prototype.close;
      const runSpy = spyOn(Database.prototype, 'run').mockImplementation(function (
        this: any,
        ...args: any[]
      ) {
        if (busyOnce && typeof args[0] === 'string' && args[0].includes('PRAGMA journal_mode')) {
          busyOnce = false;
          throw new Error('database is busy');
        }
        return origRun.apply(this, args as any);
      });
      let closeThrowOnce = true;
      const closeBusySpy = spyOn(Database.prototype, 'close').mockImplementation(function (
        this: any,
      ) {
        if (closeThrowOnce) {
          closeThrowOnce = false;
          throw new Error('close during busy retry failed');
        }
        return origClose.apply(this);
      });
      const storageBusy = new SqliteActorStorage({ inMemory: true });
      try {
        await storageBusy.set('a-busy', 'k', 1);
      } finally {
        runSpy.mockRestore();
        closeBusySpy.mockRestore();
      }
      await storageBusy.close();

      const runSpy2 = spyOn(Database.prototype, 'run').mockImplementation(() => {
        throw new Error('fatal init error');
      });
      const closeSpy = spyOn(Database.prototype, 'close').mockImplementation(() => {
        throw new Error('close during init error');
      });
      const storageFatal = new SqliteActorStorage({ inMemory: true });
      try {
        await expect(storageFatal.set('a-fatal', 'k', 1)).rejects.toThrow('fatal init error');
      } finally {
        runSpy2.mockRestore();
        closeSpy.mockRestore();
      }
      await storageFatal.close();

      // 3. close() catches for inMemoryKeepAlive (line 1007) and temp rmSync (line 1014)
      const memStorage = new SqliteActorStorage({ inMemory: true });
      await memStorage.set('a-mem', 'k', 1);
      const keepDb = (memStorage as any).inMemoryKeepAlive.get('a-mem');
      keepDb.close = () => {
        throw new Error('keepAlive close boom');
      };
      await memStorage.close();

      const tempStorage = new SqliteActorStorage({ temp: true });
      await tempStorage.set('a-tmp', 'k', 1);
      const tempDir = tempStorage.baseDir;
      const rmSpy = spyOn(fs, 'rmSync').mockImplementation(() => {
        throw new Error('rmSync boom');
      });
      try {
        await tempStorage.close();
      } finally {
        rmSpy.mockRestore();
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('covers acquireOwnership concurrent insert branches, ROLLBACK catch, and busy retry', async () => {
    const storage = new SqliteActorStorage({ inMemory: true });
    await storage.set('own-a', 'k', 1);
    const conn = (storage as any).connections.get('own-a');
    const db = conn.db;
    const origPrepare = db.prepare.bind(db);
    const origRun = db.run.bind(db);

    // 1. Concurrent insert won by same owner (lines 684-699)
    let mode: 'same' | 'other' | 'none' = 'same';
    db.prepare = (sql: string) => {
      if (sql.startsWith('INSERT INTO "_actor_ownership"')) {
        return {
          run: () => {
            if (mode === 'same') {
              origPrepare(
                'INSERT INTO "_actor_ownership" ("id", "owner_id", "generation", "acquired_at", "lease_expires_at") VALUES (1, ?, 3, ?, ?);',
              ).run('owner-1', Date.now(), Date.now() + 10000);
            } else if (mode === 'other') {
              origPrepare(
                'INSERT INTO "_actor_ownership" ("id", "owner_id", "generation", "acquired_at", "lease_expires_at") VALUES (1, ?, 4, ?, ?);',
              ).run('owner-2', Date.now(), Date.now() + 10000);
            }
            throw new Error('UNIQUE constraint failed');
          },
        };
      }
      return origPrepare(sql);
    };

    const recSame = await storage.acquireOwnership('own-a', 'owner-1', { leaseTtlMs: 10000 });
    expect(recSame.generation).toBe(3);

    // 2. Concurrent insert won by another owner (lines 700-707)
    origPrepare('DELETE FROM "_actor_ownership";').run();
    mode = 'other';
    await expect(
      storage.acquireOwnership('own-a', 'owner-1', { leaseTtlMs: 10000 }),
    ).rejects.toThrow(ActorOwnershipConflictError);

    // 3. Insert error with no existing row (lines 708-709)
    origPrepare('DELETE FROM "_actor_ownership";').run();
    mode = 'none';
    await expect(
      storage.acquireOwnership('own-a', 'owner-1', { leaseTtlMs: 10000 }),
    ).rejects.toThrow('UNIQUE constraint failed');

    db.prepare = origPrepare;

    // 4. Busy retry (lines 764-765) and ROLLBACK catch (line 751)
    let busyCount = 0;
    db.run = (sql: string) => {
      if (sql === 'COMMIT;' && busyCount === 0) {
        busyCount++;
        throw new Error('database is locked');
      }
      if (sql === 'ROLLBACK;') {
        origRun(sql);
        throw new Error('rollback failed');
      }
      return origRun(sql);
    };
    const recAfterBusy = await storage.acquireOwnership('own-a', 'owner-1', { leaseTtlMs: 10000 });
    expect(recAfterBusy.ownerId).toBe('owner-1');
    db.run = origRun;

    await storage.close();
  });

  it('covers resetStorage scopes and listPersistedActors error catch', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-reset-cov-'));
    try {
      const storage = new SqliteActorStorage({ baseDir: tmpDir });

      // Missing scope (line 836)
      await expect(storage.resetStorage({})).rejects.toThrow(
        'resetStorage requires explicit scope',
      );

      // Non-existent baseDir (line 875)
      const ghostStorage = new SqliteActorStorage({ baseDir: path.join(tmpDir, 'does-not-exist') });
      expect(await ghostStorage.resetStorage({ all: true })).toEqual([]);
      await ghostStorage.close();

      // actorName without namespace (lines 851, 899, 901-908, 911)
      await storage.set('ns1:Widget:k1', 'v', 1);
      await storage.set('Widget:k2', 'v', 2);
      const deletedByName = await storage.resetStorage({ actorName: 'Widget' });
      expect(deletedByName.length).toBeGreaterThan(0);

      // all: true on disk (lines 879-883, 885)
      await storage.set('ns2:Gadget:k1', 'v', 1);
      const deletedAll = await storage.resetStorage({ all: true });
      expect(deletedAll.length).toBeGreaterThan(0);

      // actorName + actorKey with unlinkSync throwing (line 925)
      await storage.set('ns3:Item:k1', 'v', 1);
      const unlinkSpy = spyOn(fs, 'unlinkSync').mockImplementation(() => {
        throw new Error('unlink failed');
      });
      try {
        await storage.resetStorage({ namespace: 'ns3', actorName: 'Item', actorKey: 'k1' });
      } finally {
        unlinkSpy.mockRestore();
      }

      // listPersistedActors catch (line 986)
      const readdirSpy = spyOn(fs, 'readdirSync').mockImplementation(() => {
        throw new Error('readdir failed');
      });
      try {
        expect(await storage.listPersistedActors()).toEqual([]);
      } finally {
        readdirSpy.mockRestore();
      }

      await storage.close();

      // inMemoryKeepAlive close catch in resetStorage (line 862)
      const memStorage = new SqliteActorStorage({ inMemory: true });
      await memStorage.set('Widget:k1', 'v', 1);
      const keepDb = (memStorage as any).inMemoryKeepAlive.get('Widget:k1');
      keepDb.close = () => {
        throw new Error('keep close boom');
      };
      await memStorage.resetStorage({ actorName: 'Widget' });
      await memStorage.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
