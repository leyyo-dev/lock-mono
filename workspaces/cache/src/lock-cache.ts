import { DeveloperError } from '@leyyo/core';
import { locks, type LockSpace } from '@leyyo/lock';
import { cacheLockStore, type CacheRef } from './cache-store.ts';

/** Where a lock store holds its leases: a Redis connection of `@leyyo/cache`. */
export interface LockCacheOptions {
  /**
   * The Redis connection of `@leyyo/cache`: its name in `cache` (looked up when the store opens),
   * a DI token or the connection itself (`prv.6.3`).
   */
  readonly cache: CacheRef;
  /**
   * How long one script of a lock may take, in milliseconds, before the call fails with
   * `CacheTimeoutError`; 2 seconds by default, `0` sets no limit.
   */
  readonly commandTimeoutMs?: number;
}

/**
 * The setup of a lock store on Redis: `LockCache.create().configure({ cache: 'main' }).attach()`;
 * then `locks.withLock('invoice:42', work)` holds its leases in the Redis connection `main` of
 * `@leyyo/cache`, judged by the clock of Redis.
 */
export class LockCache {
  private _options: LockCacheOptions | undefined;

  private constructor(private readonly _name: string) {}

  /** Starts the setup of the lock store of a name (`main` by default). */
  static create(name = 'main'): LockCache {
    return new LockCache(name);
  }

  /**
   * Names the Redis connection.
   * @throws {DeveloperError} `leyyo.lock.cache.configured` when called twice.
   */
  configure(options: LockCacheOptions): this {
    if (this._options !== undefined) {
      throw new DeveloperError(
        'leyyo.lock.cache.configured',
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
   * Adds the store to `locks`; it opens with the application (`LockHost`).
   * @throws {DeveloperError} `leyyo.lock.cache.not-configured` without `configure`, and the
   * errors of `locks.attach`.
   */
  attach(): LockSpace {
    const options = this._options;
    if (options === undefined) {
      throw new DeveloperError(
        'leyyo.lock.cache.not-configured',
        `The lock store ${this._name} names no cache connection`,
        {
          locks: this._name,
          fix: `LockCache.create('${this._name}').configure({ cache: 'main' }).attach()`,
        },
      );
    }
    return locks.attach(this._name, cacheLockStore(options.cache, options.commandTimeoutMs));
  }
}
