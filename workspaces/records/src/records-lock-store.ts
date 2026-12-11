import { config } from '@leyyo/core';
import {
  RecordCollection,
  RecordConflictError,
  type StoreValue,
  type SystemRecord,
} from '@leyyo/record';
import { LockSchemaConfig, type LockStore } from '@leyyo/lock';

/** The namespace of the collection: the table is `{prefix}lock_{collection}`, `lock_leases` by default. */
export const LOCK_RECORDS_NAMESPACE = 'lock';
/** The name of the collection in its namespace when `collection` is left out. */
export const LOCK_RECORDS_NAME = 'leases';

/** A key as the collection keeps it: its last fence and when its lease ends. */
export interface LockLeaseBody extends StoreValue {
  /** The fence of the last holder; kept after a release, so the next one is higher. */
  readonly fence: number;
  /**
   * When the lease of the holder ends, in milliseconds since the epoch by the store's clock; `0`
   * once released.
   */
  readonly heldUntil: number;
}

/** Options of the store on the records; `LockRecords.configure` takes them. */
export interface RecordsLockStoreOptions {
  /** The record store the leases live in, by name (`recordStores.get(store)`, opened late). */
  readonly store: string;
  /**
   * The name of the collection in the namespace `lock`, lowercase snake_case; `leases` by
   * default. Lock stores of several names on one record store may share it: their keys then share
   * one key space.
   */
  readonly collection?: string;
  /**
   * How long the offset to the store's clock is used before it is read again, in milliseconds
   * (`clockRefreshMs` of the collection); 10 s by default, `0` reads the store's clock every time.
   */
  readonly clockRefreshMs?: number;
}

/**
 * The store of locks on the system records of `@leyyo/record`: the collection
 * `lock.leases` (`leyyo_lock_leases`) on any record store, one record per key.
 */
export interface RecordsLockStore extends LockStore {
  /** The record collection, for a schema plan or a look at the leases. */
  readonly records: RecordCollection<LockLeaseBody>;
  /** What the schema step `lock` makes: the collection, `collection leyyo_lock_leases`. */
  planSchema(): Promise<readonly string[]>;
  /**
   * Creates the collection unless it exists (`ensure()` of the record layer): the schema step
   * `lock` (the step `records.lock.{store}` of the record layer does it too), never on every
   * connect.
   */
  applySchema(): Promise<void>;
}

/** How often a change that lost a race (a moved revision) reads the key again. */
const TRIES = 3;

/**
 * Every change is a write at the revision read, so of many writers one wins; every time is the
 * store's (`now()` of the collection), never the pod's.
 */
class RecordsLockStoreImpl implements RecordsLockStore {
  readonly name: string;
  readonly records: RecordCollection<LockLeaseBody>;

  constructor(options: RecordsLockStoreOptions) {
    const store = options.store;
    this.name = `records:${store}`;
    this.records = RecordCollection.define<LockLeaseBody>({
      namespace: LOCK_RECORDS_NAMESPACE,
      name: options.collection ?? LOCK_RECORDS_NAME,
      store,
      // LOCK_SCHEMA_ON_START, else SCHEMA_ON_START, decides whether the start makes it.
      schemaOnStart: () => config.get(LockSchemaConfig).onStart,
      ...(options.clockRefreshMs === undefined ? {} : { clockRefreshMs: options.clockRefreshMs }),
    });
  }

  /**
   * Finds the record store and checks that it has a clock: the collection has no TTL or claims,
   * so the record layer would not ask for it on its own. `start()` of the collection makes it where
   * `LOCK_SCHEMA_ON_START`, else `SCHEMA_ON_START` (`schemaSteps.isOnStart` of `@leyyo/core`), says
   * so (development and test) and checks that it exists, so in staging and production the start
   * stops until `leyyo run core.schema` made it.
   * @throws {DeveloperError} `leyyo.record.missing-collection`,
   * `leyyo.record.store.not-found`, `leyyo.record.store.no-capability`.
   */
  async open(): Promise<void> {
    await this.records.start();
    this.records.store.need('clock');
  }

  planSchema(): Promise<readonly string[]> {
    return Promise.resolve([`collection ${this.records.table}`]);
  }

  applySchema(): Promise<void> {
    return this.records.ensure();
  }

  async acquire(key: string, leaseMs: number): Promise<number | undefined> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const now = await this.records.now();
      let found = await this.records.get(key);
      if (found === undefined) {
        const done = await this.records.insertIfAbsent(key, { fence: 1, heldUntil: now + leaseMs });
        if (done.isInserted) {
          return 1;
        }
        found = done.record;
      }
      if (found.value.heldUntil > now) {
        return undefined;
      }
      // Free or ended: taken at the revision read, so of two pods that read it one writes.
      const fence = found.value.fence + 1;
      if (await this._write(found, { fence, heldUntil: now + leaseMs })) {
        return fence;
      }
    }
    return undefined;
  }

  async renew(key: string, fence: number, leaseMs: number): Promise<boolean> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const now = await this.records.now();
      const found = await this.records.get(key);
      if (found?.value.fence !== fence || found.value.heldUntil <= now) {
        return false;
      }
      if (await this._write(found, { fence, heldUntil: now + leaseMs })) {
        return true;
      }
    }
    return false;
  }

  async release(key: string, fence: number): Promise<boolean> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const found = await this.records.get(key);
      if (found?.value.fence !== fence) {
        return false;
      }
      // Released already: the same answer as the first release.
      if (found.value.heldUntil === 0) {
        return true;
      }
      if (await this._write(found, { fence, heldUntil: 0 })) {
        return true;
      }
    }
    return false;
  }

  async holder(key: string): Promise<number | undefined> {
    const now = await this.records.now();
    const found = await this.records.get(key);
    return found !== undefined && found.value.heldUntil > now ? found.value.fence : undefined;
  }

  /** Writes the key at the revision read: `false` when another writer moved it on or removed it. */
  private async _write(found: SystemRecord<LockLeaseBody>, value: LockLeaseBody): Promise<boolean> {
    try {
      await this.records.update(found.key, value, found.revision);
      return true;
    } catch (e) {
      if (e instanceof RecordConflictError) {
        return false;
      }
      throw e;
    }
  }
}

/**
 * A new store of locks on the system records of a record store; the application attaches it with
 * `LockRecords.create().configure({ store: 'main' }).attach()`, tests build it here. The schema steps `lock` and
 * `records.lock.{store}` of `@leyyo/core` make its collection (`leyyo run core.schema`); in
 * development and test the start does.
 * @throws {DeveloperError} `leyyo.record.invalid-name` for a configured table prefix that
 * makes the name too long (at the first use).
 */
export function recordsLockStore(options: RecordsLockStoreOptions): RecordsLockStore {
  return new RecordsLockStoreImpl(options);
}
