import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { sqls, type SqlBase, type SqlServerOptions } from '@leyyo/sql';
import { SqlMysql } from '@leyyo/sql-mysql';
import { SqlPostgres } from '@leyyo/sql-postgres';
import { SqlSqlite } from '@leyyo/sql-sqlite';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';
import { sqlLockStore } from '@leyyo/lock-sql';
import { testMatch, testTool } from '@leyyo/core/testing';

afterEach(async () => {
  for (const db of sqls.list()) {
    await db.close();
  }
  sqls.$testReset();
});

let count = 0;
const sqlite = async (): Promise<SqlSqlite> => {
  count++;
  const db = SqlSqlite.create(`lock-${String(count)}`)
    .configure({ file: ':memory:' })
    .attach();
  await db.connect();
  return db;
};

// SQLite runs in memory, so the shared suite always runs.
lockStoreSuite('sqlite', async () => {
  const store = sqlLockStore(await sqlite(), { shouldCreateTables: true });
  await store.open();
  return { store };
});

/** A database of the leyyo catalog: its driver, its env prefix and its default port. */
interface ServerCase {
  readonly name: string;
  readonly prefix: string;
  readonly port: number;
  readonly attach: (name: string, options: SqlServerOptions) => SqlBase;
}

// Each database runs when its `{PREFIX}_HOST` is set, with the other keys of its driver (dsr.7.1);
// the table is dropped before each test.
const SERVERS: readonly ServerCase[] = [
  {
    name: 'postgres',
    prefix: 'SQL_POSTGRES',
    port: 35432,
    attach: (n, o) => SqlPostgres.create(n).configure(o).attach(),
  },
  {
    name: 'mysql',
    prefix: 'SQL_MYSQL',
    port: 33306,
    attach: (n, o) => SqlMysql.create(n).configure(o).attach(),
  },
];

for (const server of SERVERS) {
  const env = testTool.envOf(server.prefix);
  const host = env['host'];
  if (host === undefined) {
    continue;
  }
  lockStoreSuite(server.name, async () => {
    count++;
    const db = server.attach(`lock-${server.name}-${String(count)}`, {
      host,
      port: Number(env['port'] ?? server.port),
      database: env['database'] ?? 'leyyo_test',
      user: env['user'] ?? '',
      ...(env['password'] === undefined ? {} : { password: env['password'] }),
    });
    await db.connect();
    try {
      await db.execute('DROP TABLE lock_leases');
    } catch {
      // Not there yet.
    }
    const store = sqlLockStore(db, { shouldCreateTables: true });
    await store.open();
    return { store };
  });
}

describe('opening', () => {
  test('[lock-t28] finds the connection by its name', async () => {
    await sqlite();
    const store = sqlLockStore(`lock-${String(count)}`, { shouldCreateTables: true });
    await store.open();
    assert.equal(store.name, `sql:lock-${String(count)}`);
  });

  test('[lock-t29] a missing table stops the start unless it may be created', async () => {
    const store = sqlLockStore(await sqlite());
    await assert.rejects(store.open(), testMatch.error({ code: 'leyyo.lock.sql.missing-table' }));
  });

  test('[lock-t30] an unknown connection name is a developer error', async () => {
    await assert.rejects(
      sqlLockStore('nope').open(),
      testMatch.error({ code: 'leyyo.lock.sql.not-found' }),
    );
  });

  test('[lock-t31] the schema step makes the table, so a store without shouldCreateTables opens', async () => {
    const store = sqlLockStore(await sqlite());
    assert.ok(
      (await store.planSchema?.())?.[0]?.startsWith('CREATE TABLE IF NOT EXISTS lock_leases'),
    );
    await store.applySchema?.();
    await store.applySchema?.();
    await store.open();
    assert.notEqual(await store.acquire('a', 1000), undefined);
  });
});
