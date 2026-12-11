/**
 * A clock that counts milliseconds. A lock store measures leases with the clock of the store
 * (the database, Redis); a store that has none it can read measures them with a clock like this,
 * and a test gives a fake one (`fakeLockClock` of `@leyyo/lock-testing`).
 */
export interface LockClock {
  /** Milliseconds; only differences between two readings count. */
  now(): number;
}

/**
 * Where locks are held. The application attaches one by name (`LockRecords` of
 * `@leyyo/lock-records` on any record store, `LockCache` of `@leyyo/lock-cache` on Redis); the
 * memory store is `memoryLockStore` (`locks.attachMemory()`).
 *
 * Every method is atomic for its key, also across pods: of many callers that acquire a key at the
 * same moment, one gets it. A lease is measured with the clock of the store, never with the clock
 * of the pod that asked, so clocks of pods that differ change nothing.
 *
 * Every acquire gives the key a new **fence**: a number above every fence the key had before, also
 * after a release. A holder whose lease ended keeps its old fence, which the store then refuses.
 */
export interface LockStore {
  /** For logs: `memory`, `sql:main`. */
  readonly name: string;
  /** Resolves what the store is plugged into and checks it; called once, before the first use. */
  open(): Promise<void>;
  /**
   * What the schema step `lock` would make (`leyyo run core.schema --dry-run`): one line per table
   * or collection. A store without a schema of its own leaves it out.
   */
  planSchema?(): Promise<readonly string[]>;
  /**
   * Makes the table or collection when it is missing, leaving what exists; may run again and on
   * several pods. The step `lock` of `leyyo run core.schema` calls it.
   */
  applySchema?(): Promise<void>;
  /**
   * Takes the key for `leaseMs` when nobody holds it or the lease of its holder ended: the new
   * fence of the key, or `undefined` when another holder has it.
   */
  acquire(key: string, leaseMs: number): Promise<number | undefined>;
  /**
   * Holds the key `leaseMs` longer, counted from now: only while `fence` holds it and its lease has
   * not ended; `false` otherwise.
   */
  renew(key: string, fence: number, leaseMs: number): Promise<boolean>;
  /**
   * Frees the key while `fence` is its fence (its lease may have ended, as long as nobody took
   * the key since); `false` when another holder took it. The fence of the key is kept.
   */
  release(key: string, fence: number): Promise<boolean>;
  /** The fence that holds the key now, or `undefined` when it is free. */
  holder(key: string): Promise<number | undefined>;
}
