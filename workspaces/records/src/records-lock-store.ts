import { randomUUID } from 'node:crypto';
import { config, logger } from '@leyyo/core';
import {
  RecordCollection,
  RecordConflictError,
  type StoreValue,
  type SystemRecord,
} from '@leyyo/record';
import { LockSchemaConfig, type LockStore } from '@leyyo/lock';
import { FQN } from './leyyo/namespace.ts';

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
  /**
   * Which acquire took it, until the first renewal or the release: an acquire that got no answer
   * finds its own lock by it. A record of a version before it has none.
   */
  readonly token?: string;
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
  /**
   * Creates the collection at `open` unless it exists (`applySchema`), in every environment;
   * `false` by default: the schema step `records.lock.{store}` of `@leyyo/core` makes it
   * (`leyyo run core.schema`), and in development and test the start does. The same option as of
   * `SchedulerRecords`. Pods that open together may all create it; one that another pod made
   * meanwhile counts as made.
   */
  readonly shouldCreateCollections?: boolean;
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

/** The default of `clockRefreshMs`: 10 seconds, as of the record layer. */
const CLOCK_REFRESH_MS = 10_000;

/**
 * How far the wall clock may move from the monotonic one before the store's clock is read again,
 * in milliseconds: more is a step of the clock or a suspended machine.
 */
const CLOCK_STEP_MS = 500;

/** The store's clock as read once, with both clocks of this process halfway through the call. */
interface ClockReading {
  readonly storeMs: number;
  readonly wallMs: number;
  readonly monotonicMs: number;
}

/** The waits between the tries to take back an acquire that got no answer: 250 ms up to 2 s. */
const TAKE_BACK_WAITS = { firstMs: 250, mostMs: 2_000 } as const;

const log = logger.named(FQN.of('RecordsLockStore'));

/** How often a change that lost a race (a moved revision) reads the key again. */
const TRIES = 3;

/**
 * Every change is a write at the revision read, so of many writers one wins; every time is the
 * store's, never the pod's: between two reads of it the monotonic clock counts on, so a step of
 * the pod's wall clock never ends or extends a lease.
 */
class RecordsLockStoreImpl implements RecordsLockStore {
  readonly name: string;
  readonly records: RecordCollection<LockLeaseBody>;
  private readonly _clockRefreshMs: number;
  private readonly _shouldCreateCollections: boolean;
  private _reading: ClockReading | undefined;

  constructor(options: RecordsLockStoreOptions) {
    const store = options.store;
    this.name = `records:${store}`;
    this._clockRefreshMs = options.clockRefreshMs ?? CLOCK_REFRESH_MS;
    this._shouldCreateCollections = options.shouldCreateCollections ?? false;
    this.records = RecordCollection.define<LockLeaseBody>({
      namespace: LOCK_RECORDS_NAMESPACE,
      name: options.collection ?? LOCK_RECORDS_NAME,
      store,
      // Other pods must see a lease at once, and a rollback of the caller must not free it.
      shouldJoinTransaction: false,
      // LOCK_SCHEMA_ON_START, else SCHEMA_ON_START, decides whether the start makes it.
      schemaOnStart: () => config.get(LockSchemaConfig).onStart,
      // The offset is kept here, on the monotonic clock; the collection's follows the wall clock.
      clockRefreshMs: 0,
    });
  }

  /**
   * Finds the record store and checks that it has a clock: the collection has no TTL or claims,
   * so the record layer would not ask for it on its own. With `shouldCreateCollections` it creates
   * the collection first. `start()` of the collection makes it where
   * `LOCK_SCHEMA_ON_START`, else `SCHEMA_ON_START` (`schemaSteps.isOnStart` of `@leyyo/core`), says
   * so (development and test) and checks that it exists, so in staging and production the start
   * stops until `leyyo run core.schema` made it.
   * @throws {DeveloperError} `leyyo.record.missing-collection`,
   * `leyyo.record.store.not-found`, `leyyo.record.store.no-capability`.
   */
  async open(): Promise<void> {
    // The schema first: the start checks that the collection exists.
    if (this._shouldCreateCollections) {
      await this.applySchema();
    }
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
    const token = randomUUID();
    // The revision of the last write sent; `undefined` for the insert of a new key.
    let sent: { readonly revision: string | undefined } | undefined;
    try {
      for (let attempt = 0; attempt < TRIES; attempt++) {
        const now = await this._now();
        const heldUntil = now + leaseMs;
        let found = await this.records.get(key);
        if (found === undefined) {
          sent = { revision: undefined };
          const done = await this.records.insertIfAbsent(key, { fence: 1, heldUntil, token });
          if (done.isInserted) {
            return 1;
          }
          found = done.record;
        }
        if (found.value.heldUntil > now) {
          // Its own token: the driver sent the write again after the first one was committed.
          return found.value.token === token ? found.value.fence : undefined;
        }
        // Free or ended: taken at the revision read, so of two pods that read it one writes.
        const fence = found.value.fence + 1;
        sent = { revision: found.revision };
        if (await this._write(found, { fence, heldUntil, token })) {
          return fence;
        }
      }
      // The last conflict may be its own write, committed and sent again by the driver.
      const last = await this.records.get(key);
      return last?.value.token === token ? last.value.fence : undefined;
    } catch (e) {
      if (sent !== undefined) {
        void this._takeBack(key, token, sent.revision, leaseMs);
      }
      throw e;
    }
  }

  async renew(key: string, fence: number, leaseMs: number): Promise<boolean> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const now = await this._now();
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
    const now = await this._now();
    const found = await this.records.get(key);
    return found !== undefined && found.value.heldUntil > now ? found.value.fence : undefined;
  }

  /** The store's clock: read at most `clockRefreshMs` ago, else read now. */
  private async _now(): Promise<number> {
    const last = this._reading;
    if (last !== undefined) {
      const passed = performance.now() - last.monotonicMs;
      const isStepped = Math.abs(Date.now() - last.wallMs - passed) > CLOCK_STEP_MS;
      if (passed < this._clockRefreshMs && !isStepped) {
        return last.storeMs + Math.floor(passed);
      }
    }
    const sentAt = performance.now();
    const storeMs = await this.records.now();
    const answeredAt = performance.now();
    const halfMs = (answeredAt - sentAt) / 2;
    this._reading = {
      storeMs,
      wallMs: Date.now() - halfMs,
      monotonicMs: answeredAt - halfMs,
    };
    return storeMs;
  }

  /**
   * Frees the lock an acquire may have taken when its write failed: nobody holds it. Tried until
   * it is settled or the lease is over, which counts from before the write by the store's clock.
   */
  private async _takeBack(
    key: string,
    token: string,
    revision: string | undefined,
    leaseMs: number,
  ): Promise<void> {
    const until = performance.now() + leaseMs;
    let failure: unknown;
    let waitMs: number = TAKE_BACK_WAITS.firstMs;
    for (;;) {
      // A try never opens a store that was closed.
      if (this.records.store.isConnected) {
        try {
          if (await this._settle(key, token, revision)) {
            return;
          }
        } catch (e) {
          failure = e;
        }
      }
      if (performance.now() + waitMs >= until) {
        log.warn(
          'a lock whose acquire got no answer could not be freed; its lease ends it',
          failure,
          {
            key,
          },
        );
        return;
      }
      const pauseMs = waitMs;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, pauseMs).unref();
      });
      waitMs = Math.min(waitMs * 2, TAKE_BACK_WAITS.mostMs);
    }
  }

  /**
   * Frees the key while the token holds it. A write not seen yet may still commit, so its place is
   * taken: the key it would insert is there, the revision it was sent at moved on.
   * @returns `false` when another writer was faster and the key is to be read again.
   */
  private async _settle(
    key: string,
    token: string,
    revision: string | undefined,
  ): Promise<boolean> {
    const found = await this.records.get(key);
    if (found === undefined) {
      return (
        revision !== undefined ||
        (await this.records.insertIfAbsent(key, { fence: 1, heldUntil: 0 })).isInserted
      );
    }
    if (found.value.token === token) {
      return this._write(found, { fence: found.value.fence, heldUntil: 0 });
    }
    return found.revision !== revision || this._write(found, found.value);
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
