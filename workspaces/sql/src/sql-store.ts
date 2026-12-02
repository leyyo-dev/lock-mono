import { container, DeveloperError, Token } from '@leyyo/core';
import type { LockStore } from '@leyyo/lock';
import { SqlBase, SqlQueryError, sqls, type SqlResult } from '@leyyo/sql';
import { DIALECTS, type Dialect } from './dialects.ts';

/** Options of `sqlLockStore`. */
export interface SqlLockStoreOptions {
  /**
   * Creates the table whenever the store opens. Without it the schema step `lock` of `@leyyo/core`
   * makes it (`leyyo run core.schema`, or at the start where `schemaSteps.isOnStart` says so), and
   * a missing table stops the start.
   */
  readonly shouldCreateTables?: boolean;
}

/** A SQL connection, given by its name in `sqls`, a DI token or the object itself (`prv.6.3`). */
export type SqlRef = string | Token<SqlBase> | SqlBase;

/** A row of `lock_leases` as a statement gives it back. */
type Row = Record<string, unknown>;

/** How often an acquire in steps reads the key again after its guarded write lost a race. */
const TRIES = 3;

/** Whether the value is a SQL connection; narrows to `SqlBase` with its unknown type parameters. */
const isSql = (value: unknown): value is SqlBase => value instanceof SqlBase;

/**
 * The store of locks on a SQL connection of `@leyyo/sql` (PostgreSQL, SQLite, MySQL; CockroachDB,
 * YugabyteDB and TiDB through the dialect they speak): the table `lock_leases`, one row per key
 * with its last fence and the end of its lease in epoch milliseconds by the clock of the database.
 * Every change is one conditional statement, and every time is the database's own.
 */
class SqlLockStore implements LockStore {
  private readonly _ref: SqlRef;
  private readonly _shouldCreateTables: boolean;
  private _db: SqlBase | undefined;
  private _dialect: Dialect | undefined;

  constructor(ref: SqlRef, options: SqlLockStoreOptions) {
    this._ref = ref;
    this._shouldCreateTables = options.shouldCreateTables ?? false;
  }

  get name(): string {
    return `sql:${this._db?.name ?? (typeof this._ref === 'string' ? this._ref : '?')}`;
  }

  /**
   * Resolves the connection and checks its database and the table.
   * @throws {DeveloperError} `leyyo.lock.sql.not-found`, `leyyo.lock.sql.wrong-kind`,
   * `leyyo.lock.sql.unsupported-database`, `leyyo.lock.sql.missing-table`.
   */
  async open(): Promise<void> {
    const { db, d } = this._connect();
    if (this._shouldCreateTables) {
      for (const statement of d.ddl) {
        await db.execute(statement);
      }
    } else {
      await this._checkTable(db);
    }
  }

  planSchema(): Promise<readonly string[]> {
    return Promise.resolve(this._connect().d.ddl);
  }

  async applySchema(): Promise<void> {
    const { db, d } = this._connect();
    for (const statement of d.ddl) {
      await db.execute(statement);
    }
  }

  async acquire(key: string, leaseMs: number): Promise<number | undefined> {
    const d = this._ready().d;
    if (d.acquire !== undefined) {
      const { rows } = await this._run(d.acquire, [key, leaseMs]);
      const [row] = rows;
      return row === undefined ? undefined : Number(row['fence']);
    }
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const { rows } = await this._run(
        `SELECT fence, CASE WHEN expires_at <= ${d.now} THEN 1 ELSE 0 END AS is_free ` +
          'FROM lock_leases WHERE lock_key = {1}',
        [key],
      );
      const [row] = rows;
      if (row === undefined) {
        await this._run(d.insertFree, [key]);
        continue;
      }
      if (Number(row['is_free']) !== 1) {
        return undefined;
      }
      // Guarded by the fence it read: of two pods that read the same free key, one writes.
      const fence = Number(row['fence']);
      const { affected } = await this._run(
        `UPDATE lock_leases SET fence = {2}, expires_at = ${d.now} + {3} ` +
          `WHERE lock_key = {1} AND fence = {4} AND expires_at <= ${d.now}`,
        [key, fence + 1, leaseMs, fence],
      );
      if (affected > 0) {
        return fence + 1;
      }
    }
    return undefined;
  }

  async renew(key: string, fence: number, leaseMs: number): Promise<boolean> {
    const d = this._ready().d;
    const { affected } = await this._run(
      `UPDATE lock_leases SET expires_at = ${d.now} + {3} ` +
        `WHERE lock_key = {1} AND fence = {2} AND expires_at > ${d.now}`,
      [key, fence, leaseMs],
    );
    return affected > 0;
  }

  async release(key: string, fence: number): Promise<boolean> {
    // `expires_at` goes to 0 only from a lease: a second release finds the row free already, which
    // a database that counts changed rows (not matched ones) would answer with 0.
    const { rows } = await this._run(
      'SELECT expires_at FROM lock_leases WHERE lock_key = {1} AND fence = {2}',
      [key, fence],
    );
    const [row] = rows;
    if (row === undefined) {
      return false;
    }
    if (Number(row['expires_at']) === 0) {
      return true;
    }
    const { affected } = await this._run(
      'UPDATE lock_leases SET expires_at = 0 WHERE lock_key = {1} AND fence = {2}',
      [key, fence],
    );
    return affected > 0;
  }

  async holder(key: string): Promise<number | undefined> {
    const d = this._ready().d;
    const { rows } = await this._run(
      `SELECT fence FROM lock_leases WHERE lock_key = {1} AND expires_at > ${d.now}`,
      [key],
    );
    const [row] = rows;
    return row === undefined ? undefined : Number(row['fence']);
  }

  /**
   * The connection of the reference and the dialect of its database, resolved once.
   * @throws {DeveloperError} `leyyo.lock.sql.unsupported-database` and those of `_resolve`.
   */
  private _connect(): { readonly db: SqlBase; readonly d: Dialect } {
    if (this._db !== undefined && this._dialect !== undefined) {
      return { db: this._db, d: this._dialect };
    }
    const db = this._resolve();
    const dialect = DIALECTS[db.tech];
    if (dialect === undefined) {
      const supported = Object.keys(DIALECTS).join(', ');
      throw new DeveloperError(
        'leyyo.lock.sql.unsupported-database',
        `The SQL store of locks supports ${supported}, not ${db.tech}`,
        {
          database: db.name,
          tech: db.tech,
          hint: `The store writes SQL of its own per database, with the clock of the database; it has it for ${supported} only.`,
          fix: 'Give a connection of a supported database, or use @leyyo/lock-document or @leyyo/lock-cache.',
        },
      );
    }
    this._db = db;
    this._dialect = dialect;
    return { db, d: dialect };
  }

  private async _run(sql: string, values: readonly unknown[]): Promise<SqlResult<Row>> {
    const { db, d } = this._ready();
    const rendered = d.render(sql, values);
    const result = await db.execute(rendered.sql, rendered.params);
    return {
      affected: result.affected,
      rows: result.rows.map((r) =>
        Object.fromEntries(Object.entries(r).map(([k, v]) => [k.toLowerCase(), v])),
      ),
    };
  }

  private _ready(): { readonly db: SqlBase; readonly d: Dialect } {
    if (this._db === undefined || this._dialect === undefined) {
      throw new DeveloperError('leyyo.lock.sql.not-open', 'The SQL store is used before open()', {
        store: this.name,
        hint: 'locks opens its store before the first use; a store used directly must be opened first.',
        fix: 'await store.open() before using it, or give it to locks.use(store).',
      });
    }
    return { db: this._db, d: this._dialect };
  }

  /**
   * The connection of the reference.
   * @throws {DeveloperError} `leyyo.lock.sql.not-found`, `leyyo.lock.sql.wrong-kind`.
   */
  private _resolve(): SqlBase {
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = sqls.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.lock.sql.not-found',
          `No SQL connection is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of SQL connections (sqls) when the store opens.',
            fix: `Create the connection with the name "${ref}" (e.g. SqlPostgres.named('${ref}').configure(...)), or pass the connection itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!isSql(value)) {
      throw new DeveloperError('leyyo.lock.sql.wrong-kind', 'The store takes a SQL connection', {
        given: typeof value,
        hint: 'sqlLockStore takes a connection of @leyyo/sql: its name in sqls, its token or the object.',
        fix: "sqlLockStore('main'), or the connection .attach() returned.",
      });
    }
    return value;
  }

  /** Checks that the table has every column the store uses. */
  private async _checkTable(db: SqlBase): Promise<void> {
    try {
      await this._run('SELECT lock_key, fence, expires_at FROM lock_leases WHERE 1 = 0', []);
    } catch (e) {
      if (e instanceof SqlQueryError) {
        const error = new DeveloperError(
          'leyyo.lock.sql.missing-table',
          'The table lock_leases is missing or lacks columns; make it with the schema step lock (README) or set shouldCreateTables',
          {
            database: db.name,
            hint: 'The store reads and writes lock_leases with the columns of its README; it does not create the table unless asked.',
            fix: "Create the table with the SQL of the README of @leyyo/lock-sql, or let the store create it: sqlLockStore('main', { shouldCreateTables: true }).",
          },
        );
        error.$causes.push(e);
        throw error;
      }
      throw e;
    }
  }
}

/**
 * The store of locks on a SQL connection, given by name, token or object (`prv.6.3`):
 * `locks.use(sqlLockStore('main', { shouldCreateTables: true }))`.
 */
export function sqlLockStore(ref: SqlRef, options: SqlLockStoreOptions = {}): LockStore {
  return new SqlLockStore(ref, options);
}
