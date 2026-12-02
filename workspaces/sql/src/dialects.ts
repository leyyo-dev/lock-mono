import type { SqlParams } from '@leyyo/sql';

/**
 * What differs between the databases. Statements are written once with `{n}` for the n-th value
 * (from 1, any number of times) and `{now}` for the clock of the database in epoch milliseconds;
 * `render` turns them into the database's own placeholders.
 */
export interface Dialect {
  /** The statement with the database's placeholders, and its parameters. */
  readonly render: (sql: string, values: readonly unknown[]) => { sql: string; params: SqlParams };
  /** The clock of the database, in epoch milliseconds, as an expression. */
  readonly now: string;
  /**
   * The acquire in one statement (`{1}` the key, `{2}` the lease): inserts the key or takes it
   * when its lease ended, and returns the new `fence`; no row when it is held. Without it the store
   * acquires in steps: it reads the key, then takes it with a write guarded by the fence it read.
   */
  readonly acquire?: string;
  /** Adds the key free with fence 0 unless it is there (`{1}` the key). */
  readonly insertFree: string;
  /** The statements that create the table when it is missing. */
  readonly ddl: readonly string[];
}

const MARKER = /\{(\d+)\}/g;

/** The values of the markers in the order they stand, for `?` placeholders. */
const inOrder = (sql: string, values: readonly unknown[]): unknown[] =>
  [...sql.matchAll(MARKER)].map((m) => values[Number(m[1]) - 1]);

/** The insert-or-take of PostgreSQL and SQLite: an upsert whose update runs only on a free key. */
const upsert = (now: string): string =>
  `INSERT INTO lock_leases (lock_key, fence, expires_at) VALUES ({1}, 1, ${now} + {2}) ` +
  `ON CONFLICT (lock_key) DO UPDATE SET fence = lock_leases.fence + 1, expires_at = ${now} + {2} ` +
  `WHERE lock_leases.expires_at <= ${now} RETURNING fence`;

/** PostgreSQL and the databases that speak it (CockroachDB, YugabyteDB). */
const postgresNow = '(EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::BIGINT';
const postgres: Dialect = {
  /** Numbered placeholders, `$1`. */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '$$$1'), params: [...values] }),
  now: postgresNow,
  acquire: upsert(postgresNow),
  insertFree:
    'INSERT INTO lock_leases (lock_key, fence, expires_at) VALUES ({1}, 0, 0) ON CONFLICT (lock_key) DO NOTHING',
  ddl: [
    'CREATE TABLE IF NOT EXISTS lock_leases (lock_key VARCHAR(191) PRIMARY KEY, ' +
      'fence BIGINT NOT NULL, expires_at BIGINT NOT NULL)',
  ],
};

/** SQLite: `julianday('now')` keeps milliseconds and is the same moment within a statement. */
const sqliteNow = "CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER)";
const sqlite: Dialect = {
  /** Numbered placeholders, `?1`: statements refer to some values twice. */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '?$1'), params: [...values] }),
  now: sqliteNow,
  // SQLite has one writer at a time, so the statement is atomic as it is.
  acquire: upsert(sqliteNow),
  insertFree:
    'INSERT INTO lock_leases (lock_key, fence, expires_at) VALUES ({1}, 0, 0) ON CONFLICT (lock_key) DO NOTHING',
  ddl: [
    'CREATE TABLE IF NOT EXISTS lock_leases (lock_key TEXT PRIMARY KEY, ' +
      'fence INTEGER NOT NULL, expires_at INTEGER NOT NULL)',
  ],
};

/**
 * MySQL and TiDB: `?` placeholders, a value per place. The time is counted from the epoch in UTC,
 * so neither the zone of the server nor that of the session moves it. No `RETURNING`, so a key is
 * taken in steps.
 */
const mysql: Dialect = {
  /**
   *
   */
  render: (sql, values) => ({ sql: sql.replace(MARKER, '?'), params: inOrder(sql, values) }),
  now: "(TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', UTC_TIMESTAMP(6)) DIV 1000)",
  insertFree: 'INSERT IGNORE INTO lock_leases (lock_key, fence, expires_at) VALUES ({1}, 0, 0)',
  ddl: [
    // A binary collation: keys that differ in case are two keys, as on the other databases.
    'CREATE TABLE IF NOT EXISTS lock_leases (lock_key VARCHAR(191) CHARACTER SET utf8mb4 ' +
      'COLLATE utf8mb4_bin NOT NULL PRIMARY KEY, fence BIGINT NOT NULL, expires_at BIGINT NOT NULL)',
  ],
};

/** The dialects by the `tech` of a connection. */
export const DIALECTS: Readonly<Record<string, Dialect>> = {
  postgres,
  cockroachdb: postgres,
  yugabytedb: postgres,
  sqlite,
  mysql,
  tidb: mysql,
};
