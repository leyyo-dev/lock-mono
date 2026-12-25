import { DeveloperError } from '@leyyo/core';
import { locks, type LockSpace } from '@leyyo/lock';
import { recordsLockStore, type RecordsLockStoreOptions } from './records-lock-store.ts';

/** Where a lock store keeps its leases on the system records of `@leyyo/record`. */
export type LockRecordsOptions = RecordsLockStoreOptions;

/**
 * The setup of a lock store on the system records of `@leyyo/record`:
 * `LockRecords.create().configure({ store: 'main' }).attach()`; then
 * `locks.withLock('invoice:42', work)` holds its leases in the collection `lock.leases` of the
 * record store `main`, and `locks.get('audit')` the locks of a store attached as `audit`.
 */
export class LockRecords {
  private _options: LockRecordsOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the lock store of a name (`main` by default). */
  static create(name = 'main'): LockRecords {
    return new LockRecords(name);
  }

  /**
   * Names the record store, the collection, the clock refresh and whether `open` makes the
   * collection.
   * @throws {DeveloperError} `leyyo.lock.records.configured` when called twice.
   */
  configure(options: LockRecordsOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.lock.records.configured',
        `The lock store ${this._name} is configured`,
        {
          locks: this._name,
          fix: 'Call configure once per setup.',
        },
      );
    }
    this._options = options;
    return this;
  }

  /**
   * Adds the store to `locks`; it opens with the application (`LockHost`), its collection made
   * first where the schema config says so.
   * @throws {DeveloperError} `leyyo.lock.records.not-configured` without `configure`, and the
   * errors of `locks.attach`.
   */
  attach(): LockSpace {
    const options = this._options;
    if (options === undefined) {
      throw new DeveloperError(
        'leyyo.lock.records.not-configured',
        `The lock store ${this._name} names no record store`,
        {
          locks: this._name,
          fix: `LockRecords.create('${this._name}').configure({ store: 'main' }).attach()`,
        },
      );
    }
    const { store, collection, clockRefreshMs, shouldCreateCollections } = options;
    return locks.attach(
      this._name,
      recordsLockStore({
        store,
        ...(collection === undefined ? {} : { collection }),
        ...(clockRefreshMs === undefined ? {} : { clockRefreshMs }),
        ...(shouldCreateCollections === undefined ? {} : { shouldCreateCollections }),
      }),
    );
  }
}
