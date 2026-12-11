import type { LockClock, LockStore } from './store.ts';

/** Options of `memoryLockStore`. */
export interface MemoryLockStoreOptions {
  /** The clock of the store; `Date.now` by default, `fakeLockClock()` in a lease test. */
  readonly clock?: LockClock;
}

/** A key as the store keeps it: its last fence and when its lease ends (0 once released). */
interface Entry {
  fence: number;
  expiresAt: number;
}

const systemClock: LockClock = { now: () => Date.now() };

/**
 * The store of one process, in memory, for tests, scripts and one pod: every pod would hold its own
 * locks, so an application of several pods never runs on it (`locks` refuses it outside
 * `development` and `test` without a reason).
 */
class MemoryLockStore implements LockStore {
  readonly name = 'memory';
  private readonly _clock: LockClock;
  private readonly _keys = new Map<string, Entry>();

  constructor(options: MemoryLockStoreOptions) {
    this._clock = options.clock ?? systemClock;
  }

  open(): Promise<void> {
    return Promise.resolve();
  }

  acquire(key: string, leaseMs: number): Promise<number | undefined> {
    const now = this._clock.now();
    const entry = this._keys.get(key);
    if (entry !== undefined && entry.expiresAt > now) {
      return Promise.resolve(undefined);
    }
    const fence = (entry?.fence ?? 0) + 1;
    this._keys.set(key, { fence, expiresAt: now + leaseMs });
    return Promise.resolve(fence);
  }

  renew(key: string, fence: number, leaseMs: number): Promise<boolean> {
    const now = this._clock.now();
    const entry = this._keys.get(key);
    if (entry?.fence !== fence || entry.expiresAt <= now) {
      return Promise.resolve(false);
    }
    entry.expiresAt = now + leaseMs;
    return Promise.resolve(true);
  }

  release(key: string, fence: number): Promise<boolean> {
    const entry = this._keys.get(key);
    if (entry?.fence !== fence) {
      return Promise.resolve(false);
    }
    entry.expiresAt = 0;
    return Promise.resolve(true);
  }

  holder(key: string): Promise<number | undefined> {
    const entry = this._keys.get(key);
    return Promise.resolve(
      entry !== undefined && entry.expiresAt > this._clock.now() ? entry.fence : undefined,
    );
  }
}

/**
 * A memory store of locks, empty; each call gives its own. `locks.attachMemory()` attaches one;
 * the store suites take it as it is.
 */
export function memoryLockStore(options: MemoryLockStoreOptions = {}): LockStore {
  return new MemoryLockStore(options);
}
