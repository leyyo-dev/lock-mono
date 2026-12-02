<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
░██                    ░██                                 ░██
░██                    ░██                                 ░██
░██ ░███████  ░███████ ░██    ░██       ░███████  ░████████░██
░██░██    ░██░██    ░██░██   ░██░██████░██       ░██    ░██░██
░██░██    ░██░██       ░███████         ░███████ ░██    ░██░██
░██░██    ░██░██    ░██░██   ░██              ░██░██   ░███░██
░██ ░███████  ░███████ ░██    ░██       ░███████  ░█████░██░██
                                                        ░██
                                                        ░██
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 lock
🟩 sql
🟩 database
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental — 0.x, no stability promise yet.

# @leyyo/lock-sql

The SQL store of `@leyyo/lock`: one row per key in the table `lock_leases` of a connection of
`@leyyo/sql`, with the clock of the database. PostgreSQL, SQLite and MySQL are tested; CockroachDB
and YugabyteDB use the PostgreSQL statements, TiDB the MySQL ones.

```bash
npm install @leyyo/lock @leyyo/lock-sql @leyyo/sql @leyyo/sql-postgres
```

```ts
import { locks } from '@leyyo/lock';
import { sqlLockStore } from '@leyyo/lock-sql';

SqlPostgres.configure(SQL_POSTGRES_CONFIG);
locks.use(sqlLockStore('main')); // a name in sqls, a DI token or the connection itself
```

## How it works

- **acquire**: PostgreSQL and SQLite in one statement, an upsert that takes the key only when its
  lease ended (`INSERT ... ON CONFLICT (lock_key) DO UPDATE ... WHERE expires_at <= now RETURNING
fence`). MySQL has no `RETURNING`: it reads the key, then takes it with an update guarded by the
  fence it read, so of two pods that read the same free key one writes.
- **renew**: `UPDATE ... SET expires_at = now + lease WHERE lock_key = ? AND fence = ? AND
expires_at > now`.
- **release**: sets `expires_at` to 0 while the fence matches; the row stays, so the next fence is
  higher than every fence the key had.
- **now** is the database's: `clock_timestamp()` (PostgreSQL), `julianday('now')` (SQLite),
  `UTC_TIMESTAMP(6)` (MySQL), in epoch milliseconds. The pods' clocks never count.

## The table

The schema step `lock` (`leyyo run core.schema`, or at the start where `LOCK_SCHEMA_ON_START` /
`SCHEMA_ON_START` says so) makes it; `sqlLockStore('main', { shouldCreateTables: true })` makes it
whenever the store opens. A missing table stops the start (`leyyo.lock.sql.missing-table`).

```sql
-- PostgreSQL
CREATE TABLE IF NOT EXISTS lock_leases (lock_key VARCHAR(191) PRIMARY KEY,
  fence BIGINT NOT NULL, expires_at BIGINT NOT NULL);
-- MySQL: a binary collation, so keys that differ in case are two keys
CREATE TABLE IF NOT EXISTS lock_leases (lock_key VARCHAR(191) CHARACTER SET utf8mb4
  COLLATE utf8mb4_bin NOT NULL PRIMARY KEY, fence BIGINT NOT NULL, expires_at BIGINT NOT NULL);
```

A row per key ever locked is kept (it holds the fence); keys are names of things, so the table
stays small. Developer errors: `leyyo.lock.sql.not-found`, `leyyo.lock.sql.wrong-kind`,
`leyyo.lock.sql.unsupported-database`, `leyyo.lock.sql.missing-table`, `leyyo.lock.sql.not-open`.

## Tests

The shared suite runs on SQLite in memory always, and on PostgreSQL and MySQL when their keys are
set (`SQL_POSTGRES_HOST`, `SQL_MYSQL_HOST` and the other keys of the drivers; `ly-postgres`,
`ly-mysql` of the leyyo test containers).
