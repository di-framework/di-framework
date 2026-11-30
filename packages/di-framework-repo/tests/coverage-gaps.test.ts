import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BunSqliteAdapter } from '../src/adapters/bun-sqlite.ts';
import { D1Adapter } from '../src/adapters/d1.ts';
import { sqlWhere } from '../src/adapters/sql.ts';
import { S3BlobStorageAdapter } from '../src/blob/adapters/s3.ts';
import { isMigrationDatabase } from '../src/migrations/database.ts';
import { discoverManifestMigrations } from '../src/migrations/discovery.ts';
import { MigrationRunner } from '../src/migrations/runner.ts';
import { executeDerivedQuery, parseQueryMethod } from '../src/query-derivation.ts';
import {
  createSqlDatabase,
  isSqlDatabase,
  wrapBunSqliteDatabase,
} from '../src/sqlite/sql-database.ts';
import {
  createWasmSqliteDatabase,
  normalizeWasmSqliteError,
  WasmSqliteError,
} from '../src/sqlite/wasm.ts';

describe('SQL & adapter coverage gaps', () => {
  test('sqlWhere handles operator objects and rejects invalid operator objects', () => {
    const res = sqlWhere({ age: { gte: 18 }, name: { like: 'A%' } });
    expect(res.sql).toBe(' WHERE "age" >= ? AND "name" LIKE ?');
    expect(res.args).toEqual([18, 'A%']);

    expect(() => sqlWhere({ age: { gt: 1, lt: 2 } })).toThrow(
      'Filter operator must contain one entry',
    );
    expect(() => sqlWhere({ age: { nope: 1 } })).toThrow('Unsupported filter operator: nope');
  });

  test('BunSqliteAdapter transaction swallows ROLLBACK error and compareAndSwap checks row fallback id', async () => {
    const fakeDb: any = {
      query(sql: string) {
        return {
          all: () => [],
          get: () => null,
          run: () => {
            if (sql === 'ROLLBACK') throw new Error('rollback failed');
            return { changes: 1 };
          },
        };
      },
      close() {},
    };
    const adapter = new BunSqliteAdapter<{ pk?: string; val: string }>(fakeDb, {
      table: 'items',
      idColumn: 'pk',
      entityToRow: (e) => ({ pk: e.pk ?? '1', val: e.val }),
      rowToEntity: (r) => r as any,
    });

    await expect(
      adapter.transaction(async () => {
        throw new Error('tx boom');
      }),
    ).rejects.toThrow('tx boom');

    // compareAndSwap where next has neither pk nor id, so it falls back to nextRow[rawIdColumn] / nextRow.id
    const ok = await adapter.compareAndSwap('1', () => ({ val: 'updated' }));
    expect(ok).toBe(true);

    const adapter2 = new BunSqliteAdapter<{ val: string }>(fakeDb, {
      table: 'items',
      idColumn: 'pk',
      entityToRow: (e) => ({ id: '1', val: e.val }),
      rowToEntity: (r) => r as any,
    });
    const ok2 = await adapter2.compareAndSwap('1', () => ({ val: 'updated' }));
    expect(ok2).toBe(true);
  });

  test('D1Adapter supports nested transaction and swallows ROLLBACK error', async () => {
    const fakeD1: any = {
      prepare(sql: string) {
        return {
          bind() {
            return this;
          },
          all: async () => ({ results: [] }),
          first: async () => null,
          run: async () => {
            if (sql === 'ROLLBACK') throw new Error('d1 rollback failed');
            return { meta: { changes: 1 } };
          },
        };
      },
    };
    const adapter = new D1Adapter<{ id: string }>(fakeD1, { table: 'items' });

    const nested = await adapter.transaction(async () => {
      return adapter.transaction(async () => 'ok');
    });
    expect(nested).toBe('ok');

    await expect(
      adapter.transaction(async () => {
        throw new Error('d1 tx boom');
      }),
    ).rejects.toThrow('d1 tx boom');
  });
});

describe('S3BlobStorageAdapter coverage gaps', () => {
  const baseConfig = {
    bucket: 'test-bucket',
    region: 'us-east-1',
    accessKeyId: 'AKIA',
    secretAccessKey: 'SECRET',
    endpoint: 'https://s3.example.com',
    multipartThreshold: 4,
    partSize: 4,
  };

  test('encodes RFC3986 special chars and handles body-less Response in get()', async () => {
    let requestedUrl = '';
    const adapter = new S3BlobStorageAdapter({
      ...baseConfig,
      fetch: (async (url: string) => {
        requestedUrl = url;
        return {
          ok: true,
          status: 200,
          body: null,
          headers: new Headers({ 'content-type': 'text/plain' }),
          arrayBuffer: async () => new TextEncoder().encode('hi').buffer,
        } as unknown as Response;
      }) as typeof fetch,
    });

    const obj = await adapter.get("a(1)!'*.txt");
    expect(requestedUrl).toContain('%281%29%21%27%2A.txt');
    expect(obj).not.toBeNull();
    expect(await obj!.text()).toBe('hi');
  });

  test('rethrows non-404 errors from client.getObject and client.headObject', async () => {
    const adapter = new S3BlobStorageAdapter({
      ...baseConfig,
      client: {
        getObject: async () => {
          throw new Error('500 internal');
        },
        headObject: async () => {
          throw new Error('500 head');
        },
      },
    });

    await expect(adapter.get('k')).rejects.toThrow('500 internal');
    await expect(adapter.head('k')).rejects.toThrow('500 head');
  });

  test('multipart upload covers customMetadata and error paths', async () => {
    const payload = new Uint8Array([1, 2, 3, 4, 5, 6]);

    // 1. initiateMultipartUpload fails (!response.ok)
    {
      const adapter = new S3BlobStorageAdapter({
        ...baseConfig,
        fetch: (async () => new Response('denied', { status: 403 })) as unknown as typeof fetch,
      });
      await expect(
        adapter.put('big', payload, { customMetadata: { Author: 'alice' } }),
      ).rejects.toThrow('S3 initiateMultipartUpload failed with status 403');
    }

    // 2. initiateMultipartUpload missing UploadId in XML
    {
      const adapter = new S3BlobStorageAdapter({
        ...baseConfig,
        fetch: (async () =>
          new Response('<Result></Result>', { status: 200 })) as unknown as typeof fetch,
      });
      await expect(adapter.put('big', payload)).rejects.toThrow(
        'Failed to parse UploadId from response XML',
      );
    }

    // 3. uploadPart succeeds without ETag header
    {
      const adapter = new S3BlobStorageAdapter({
        ...baseConfig,
        fetch: (async (_url: string, init?: RequestInit) => {
          if (init?.method === 'POST') {
            return new Response(
              '<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>',
              {
                status: 200,
              },
            );
          }
          if (init?.method === 'PUT') {
            return new Response('', { status: 200 }); // no etag
          }
          return new Response('', { status: 204 }); // abort
        }) as typeof fetch,
      });
      await expect(adapter.put('big', payload)).rejects.toThrow('succeeded without ETag header');
    }

    // 4. completeMultipartUpload fails (!response.ok)
    {
      let postCount = 0;
      const adapter = new S3BlobStorageAdapter({
        ...baseConfig,
        fetch: (async (_url: string, init?: RequestInit) => {
          if (init?.method === 'POST') {
            postCount++;
            if (postCount === 1) {
              return new Response(
                '<InitiateMultipartUploadResult><UploadId>u1</UploadId></InitiateMultipartUploadResult>',
                { status: 200 },
              );
            }
            return new Response('complete failed', { status: 500 });
          }
          if (init?.method === 'PUT') {
            return new Response('', { status: 200, headers: { etag: '"e1"' } });
          }
          return new Response('', { status: 204 });
        }) as typeof fetch,
      });
      await expect(adapter.put('big', payload)).rejects.toThrow(
        'S3 completeMultipartUpload failed with status 500',
      );
    }
  });
});

describe('migrations & query-derivation coverage gaps', () => {
  test('isMigrationDatabase recognizes duck-typed database', () => {
    expect(
      isMigrationDatabase({
        first: async () => null,
        exec: async () => {},
        query: async () => [],
        run: async () => ({ changes: 0 }),
      }),
    ).toBe(true);
  });

  test('discoverManifestMigrations loads SQL files from directory option', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'di-mig-'));
    try {
      writeFileSync(join(dir, '001_init.sql'), 'CREATE TABLE t (id INTEGER);');
      const list = await discoverManifestMigrations({ directory: dir });
      expect(list.length).toBe(1);
      expect(list[0]!.version).toBe('001');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('MigrationRunner covers withLock release error, validateIntegrity errors, and close()', async () => {
    let closed = false;
    const db = createSqlDatabase({
      run: async (sql) => {
        if (sql.includes('SET locked = 0')) throw new Error('release failed');
        return { changes: 1 };
      },
      query: async () => [],
      first: async () => ({ locked: 0 }),
      exec: async () => {},
      close: async () => {
        closed = true;
      },
    });
    const runner = new MigrationRunner({ db });

    // withLock swallows releaseLock error
    const val = await runner.withLock('default', async () => 42);
    expect(val).toBe(42);

    // validateIntegrity duplicate version
    const mig = {
      version: '001',
      description: 'a',
      binding: 'default',
      checksum: 'abc',
      up: async () => {},
    };
    expect(() => runner.validateIntegrity([mig, mig], [])).toThrow(
      'Duplicate migration version detected: 001',
    );

    // validateIntegrity missing applied migration
    expect(() =>
      runner.validateIntegrity(
        [],
        [
          {
            version: '002',
            description: 'missing',
            binding: 'default',
            applied_at: '2026-01-01',
            checksum: 'xyz',
            execution_time_ms: 1,
          },
        ],
      ),
    ).toThrow("Applied migration 002 ('missing') was not found");

    await runner.close();
    expect(closed).toBe(true);
  });

  test('executeDerivedQuery ignoreCase with non-string value', async () => {
    const plan = parseQueryMethod('findByAgeIgnoreCase')!;
    const result = await executeDerivedQuery(
      plan,
      {
        findAll: async () => [
          { id: '1', age: 30 },
          { id: '2', age: 40 },
        ],
      },
      [30],
    );
    expect(result).toEqual([{ id: '1', age: 30 }]);
  });
});

describe('sqlite sql-database & wasm coverage gaps', () => {
  test('isSqlDatabase duck-typing, nested transaction, rollback error, and BunSqliteLike guards', async () => {
    expect(
      isSqlDatabase({
        run: async () => ({}),
        query: async () => [],
        first: async () => null,
        exec: async () => {},
        transaction: async (fn: any) => fn(),
      }),
    ).toBe(true);

    const db = createSqlDatabase({
      run: async () => ({ changes: 0 }),
      query: async () => [],
      exec: async (sql) => {
        if (sql === 'ROLLBACK') throw new Error('rollback boom');
      },
    });

    // Re-entrant call to outer db.transaction while already in a transaction
    const nested = await db.transaction(async () => {
      return db.transaction(async () => 'inner');
    });
    expect(nested).toBe('inner');

    // Rollback error swallowed
    await expect(
      db.transaction(async () => {
        throw new Error('outer boom');
      }),
    ).rejects.toThrow('outer boom');

    // wrapBunSqliteDatabase missing run/exec
    const minimalBun = wrapBunSqliteDatabase({
      query: () => ({ all: () => [] }),
    });
    await expect(minimalBun.run('INSERT INTO t VALUES (1)')).rejects.toThrow(
      'does not support run',
    );
    await expect(minimalBun.exec('CREATE TABLE t (id INT)')).rejects.toThrow(
      'does not support exec',
    );
  });

  test('normalizeWasmSqliteError string/Error/unknown and createWasmSqliteDatabase pragma+close error', async () => {
    const fromStr = normalizeWasmSqliteError('raw string error');
    expect(fromStr).toBeInstanceOf(WasmSqliteError);
    expect(fromStr.message).toContain('raw string error');

    const origErr = new Error('plain');
    expect(normalizeWasmSqliteError(origErr)).toBe(origErr);
    expect(normalizeWasmSqliteError(123).message).toBe('123');

    await expect(
      createWasmSqliteDatabase(':memory:', {
        module: {
          open: () => ({
            run: () => 0,
            query: () => [],
            first: () => undefined,
            exec: () => {
              throw new Error('pragma failed');
            },
            close: () => {
              throw new Error('close also failed');
            },
          }),
        },
      }),
    ).rejects.toThrow('pragma failed');
  });
});
