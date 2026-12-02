import { setTimeout as sleep } from 'node:timers/promises';
import { config, DeveloperError, logger, schemaSteps, settings, testResets } from '@leyyo/core';
import { LockSchemaConfig } from './config/lock-schema.config.ts';
import { LockHeldError } from './lock-held.error.ts';
import { LockLostError } from './lock-lost.error.ts';
import { LockSettings } from './lock.settings.ts';
import type { LockStore } from './store.ts';

/**
 * A held lock: the key, its fence and how long a lease holds. Work guarded by it hands `fence` to
 * what it writes, so a resource that keeps the highest fence it saw refuses a holder whose lease
 * ended (a fenced write).
 */
export interface Lease {
  /** The key of the lock. */
  readonly key: string;
  /**
   * The fence token: above every fence the key had before. A write guarded by the lock carries it,
   * and the resource refuses a write with a lower fence than one it already took.
   */
  readonly fence: number;
  /** How long one lease holds, in milliseconds, counted by the clock of the store. */
  readonly leaseMs: number;
  /**
   * Aborted when the lease is lost (its renewal found another holder, or its lease ended before a
   * renewal got through; the reason is a `LockLostError`) or released.
   */
  readonly signal: AbortSignal;
}

/** How `acquire` takes a lock. */
export interface AcquireOptions {
  /** How long a lease holds, in milliseconds; `LockSettings.leaseMs` (30 s) by default. */
  readonly leaseMs?: number;
  /**
   * How long `acquire` waits for a held key to come free, in milliseconds; 0 (the default) tries
   * once. It tries again every `LockSettings.retryMs`.
   */
  readonly waitMs?: number;
}

/** How `withLock` holds a lock while its work runs. */
export interface WithLockOptions extends AcquireOptions {
  /** The wait between two renewals, in milliseconds; a third of the lease by default. */
  readonly renewEveryMs?: number;
}

/** Stops a renewal loop; calling it again does nothing. */
export type StopRenewal = () => void;

/**
 * Locks of the process: a lease on a key, with a fence token, held in the store the application
 * attaches: `locks.use(recordsLockStore({ store: 'main' }))`, then `locks.withLock('invoice:42', work)`.
 */
export interface Locks {
  /** Whether a store is attached. */
  readonly isConfigured: boolean;
  /**
   * Attaches the store, once, before the first lock.
   * @throws {DeveloperError} `leyyo.lock.store-set` when a store is attached already.
   */
  use(store: LockStore): void;
  /**
   * Takes the lock of `key`, waiting up to `waitMs` for it to come free.
   * @throws {LockHeldError} when another holder kept it for the whole wait.
   * @throws {DeveloperError} `leyyo.lock.no-store`, `leyyo.lock.invalid-key`,
   * `leyyo.lock.invalid-time`.
   */
  acquire(key: string, options?: AcquireOptions): Promise<Lease>;
  /** Takes the lock of `key` once: the lease, or `undefined` when another holder has it. */
  tryAcquire(key: string, options?: Omit<AcquireOptions, 'waitMs'>): Promise<Lease | undefined>;
  /**
   * Holds the lock `leaseMs` longer (the lease's own by default), counted from now.
   * @throws {LockLostError} when its lease ended or another holder took the key.
   */
  renew(lease: Lease, leaseMs?: number): Promise<void>;
  /**
   * Frees the lock and stops its renewal loop; a released lease does nothing more.
   * @throws {LockLostError} when another holder took the key since: work done under the lease may
   * have overlapped with that holder's.
   */
  release(lease: Lease): Promise<void>;
  /**
   * Checks that the lease still holds the key, right before a step that must not run without it.
   * The store is asked; a fenced write is still the guard that cannot race.
   * @throws {LockLostError} when it does not.
   */
  check(lease: Lease): Promise<void>;
  /**
   * Renews the lease every `everyMs` (a third of the lease by default) until it is released or
   * the returned function is called; when a renewal finds the lock lost, or the lease ends before
   * a renewal got through, it aborts `lease.signal` with a `LockLostError`.
   */
  keepAlive(lease: Lease, everyMs?: number): StopRenewal;
  /**
   * Takes the lock, renews it while `work` runs and frees it afterwards; `work` gets the lease and
   * watches `lease.signal`. The result of `work`, or what it threw.
   * @throws {LockHeldError} when the lock was not got within `waitMs`.
   * @throws {LockLostError} when `work` ended but the lock had been lost while it ran.
   */
  withLock<T>(
    key: string,
    work: (lease: Lease) => Promise<T>,
    options?: WithLockOptions,
  ): Promise<T>;
  /** What the schema step `lock` would make. */
  planSchema(): Promise<readonly string[]>;
  /** Makes the table or collection of the store, when it has one. */
  applySchema(): Promise<void>;
  /**
   * Opens the store, making its schema first when `LockSchemaConfig.onStart` (or
   * `SCHEMA_ON_START`) says so; `LockHost` calls it when the application gets ready.
   */
  start(): Promise<void>;
  /** Stops every renewal loop; their leases end by themselves. `LockHost` calls it at shutdown. */
  stop(): void;
  /** Only for tests: forgets the store and stops every renewal loop. */
  $testReset(): void;
}

/** The longest key; it fits a primary key of every SQL store (MySQL's utf8mb4 index limit). */
const MAX_KEY_LENGTH = 191;

const log = logger.named('leyyo.lock.Locks');

/** A lease and what this process knows of it. */
class LeaseImpl implements Lease {
  readonly key: string;
  readonly fence: number;
  readonly leaseMs: number;
  /**
   * Until when the lease surely holds, by the monotonic clock of this process: the moment the last
   * acquire or renewal was sent plus its lease. The store's own lease starts later, so this one
   * never outlives it.
   */
  deadline: number;
  stopRenewal: StopRenewal | undefined;
  private readonly _controller = new AbortController();

  constructor(key: string, fence: number, leaseMs: number, sentAt: number) {
    this.key = key;
    this.fence = fence;
    this.leaseMs = leaseMs;
    this.deadline = sentAt + leaseMs;
  }

  get signal(): AbortSignal {
    return this._controller.signal;
  }

  /** Ends the lease here: no renewal, the signal aborted with `reason`. */
  end(reason: unknown): void {
    this.stopRenewal?.();
    this.stopRenewal = undefined;
    if (!this._controller.signal.aborted) {
      this._controller.abort(reason);
    }
  }
}

class LocksImpl implements Locks {
  private _store: LockStore | undefined;
  private _opening: Promise<LockStore> | undefined;
  private readonly _renewing = new Set<LeaseImpl>();

  get isConfigured(): boolean {
    return this._store !== undefined;
  }

  use(store: LockStore): void {
    if (this._store !== undefined) {
      throw new DeveloperError('leyyo.lock.store-set', 'Locks have a store already', {
        current: this._store.name,
        given: store.name,
        hint: 'One store holds the locks of the process, so every holder of a key asks the same one.',
        fix: 'Call locks.use(store) once, in the setup of the application.',
      });
    }
    this._store = store;
  }

  async acquire(key: string, options: AcquireOptions = {}): Promise<Lease> {
    const waitMs = this._timeOf('waitMs', options.waitMs ?? 0, 0);
    const until = performance.now() + waitMs;
    for (;;) {
      const lease = await this.tryAcquire(key, options);
      if (lease !== undefined) {
        return lease;
      }
      const left = until - performance.now();
      if (left <= 0) {
        throw new LockHeldError({ key, waitMs });
      }
      await sleep(Math.min(left, Math.max(1, settings.get(LockSettings).retryMs)));
    }
  }

  async tryAcquire(
    key: string,
    options: Omit<AcquireOptions, 'waitMs'> = {},
  ): Promise<Lease | undefined> {
    this._check(key);
    const leaseMs = this._timeOf(
      'leaseMs',
      options.leaseMs ?? settings.get(LockSettings).leaseMs,
      1,
    );
    const store = await this._open();
    const sentAt = performance.now();
    const fence = await store.acquire(key, leaseMs);
    return fence === undefined ? undefined : new LeaseImpl(key, fence, leaseMs, sentAt);
  }

  async renew(lease: Lease, leaseMs?: number): Promise<void> {
    const own = this._own(lease);
    const ms = this._timeOf('leaseMs', leaseMs ?? own.leaseMs, 1);
    this._ensureLive(own);
    const store = await this._open();
    const sentAt = performance.now();
    if (!(await store.renew(own.key, own.fence, ms))) {
      const error = this._lost(own);
      own.end(error);
      throw error;
    }
    own.deadline = sentAt + ms;
  }

  async release(lease: Lease): Promise<void> {
    const own = this._own(lease);
    own.stopRenewal?.();
    own.stopRenewal = undefined;
    this._renewing.delete(own);
    const store = await this._open();
    const isFreed = await store.release(own.key, own.fence);
    const error = this._lost(own);
    own.end(error);
    if (!isFreed) {
      throw error;
    }
  }

  async check(lease: Lease): Promise<void> {
    const own = this._own(lease);
    this._ensureLive(own);
    const store = await this._open();
    if ((await store.holder(own.key)) !== own.fence) {
      const error = this._lost(own);
      own.end(error);
      throw error;
    }
  }

  keepAlive(lease: Lease, everyMs?: number): StopRenewal {
    const own = this._own(lease);
    own.stopRenewal?.();
    const ms = this._timeOf('renewEveryMs', everyMs ?? Math.floor(own.leaseMs / 3), 1);
    let isRunning = false;
    // A plain timer on purpose, not `backgroundWork.every`: it lives only while the work runs, and
    // on an isolate a loop of `backgroundWork` runs only at the next tick, after the lease ended.
    const timer = setInterval(() => {
      if (isRunning) {
        return;
      }
      isRunning = true;
      void this._renewOnce(own).finally(() => {
        isRunning = false;
      });
    }, ms);
    timer.unref();
    const stop = (): void => {
      clearInterval(timer);
      this._renewing.delete(own);
      if (own.stopRenewal === stop) {
        own.stopRenewal = undefined;
      }
    };
    own.stopRenewal = stop;
    this._renewing.add(own);
    return stop;
  }

  async withLock<T>(
    key: string,
    work: (lease: Lease) => Promise<T>,
    options: WithLockOptions = {},
  ): Promise<T> {
    const lease = await this.acquire(key, options);
    this.keepAlive(lease, options.renewEveryMs);
    let result: T;
    try {
      result = await work(lease);
    } catch (e) {
      await this.release(lease).catch((released: unknown) => {
        log.warn('the lock of failed work was lost before its release', released);
      });
      throw e;
    }
    await this.release(lease);
    return result;
  }

  async planSchema(): Promise<readonly string[]> {
    return (await this._store?.planSchema?.()) ?? [];
  }

  async applySchema(): Promise<void> {
    await this._store?.applySchema?.();
  }

  async start(): Promise<void> {
    const store = this._store;
    if (store === undefined) {
      return;
    }
    // Only a store with a schema of its own asks the config, so a store of a test needs none.
    if (
      store.applySchema !== undefined &&
      schemaSteps.isOnStart(config.get(LockSchemaConfig).onStart)
    ) {
      await store.applySchema();
    }
    await this._open();
    log.info('started', { store: store.name });
  }

  stop(): void {
    for (const lease of [...this._renewing]) {
      lease.stopRenewal?.();
    }
    this._renewing.clear();
  }

  $testReset(): void {
    this.stop();
    this._store = undefined;
    this._opening = undefined;
  }

  /** One renewal of the loop: a lost lock or an ended lease aborts the lease's signal. */
  private async _renewOnce(lease: LeaseImpl): Promise<void> {
    try {
      await this.renew(lease);
    } catch (e) {
      if (e instanceof LockLostError) {
        log.warn('a lock was lost while its work ran', { key: lease.key, fence: lease.fence });
        lease.end(e);
        this._renewing.delete(lease);
        return;
      }
      if (performance.now() >= lease.deadline) {
        log.warn('a lock could not be renewed before its lease ended', e);
        lease.end(this._lost(lease));
        this._renewing.delete(lease);
        return;
      }
      log.warn('a lock was not renewed; the next renewal tries again', e);
    }
  }

  /** The store, opened once; concurrent first uses share one open. */
  private _open(): Promise<LockStore> {
    const store = this._store;
    if (store === undefined) {
      return Promise.reject(this._noStore());
    }
    this._opening ??= store.open().then(
      () => store,
      (e: unknown) => {
        this._opening = undefined;
        throw e;
      },
    );
    return this._opening;
  }

  /** A lease that ended here (released, lost, or its lease passed) is lost. */
  private _ensureLive(lease: LeaseImpl): void {
    if (lease.signal.aborted || performance.now() >= lease.deadline) {
      const error = this._lost(lease);
      lease.end(error);
      throw error;
    }
  }

  private _lost(lease: LeaseImpl): LockLostError {
    return new LockLostError({ key: lease.key, fence: lease.fence });
  }

  /** The lease as this package made it. */
  private _own(lease: Lease): LeaseImpl {
    if (!(lease instanceof LeaseImpl)) {
      throw new DeveloperError('leyyo.lock.foreign-lease', 'The lease was not made by locks', {
        key: lease.key,
        hint: 'A lease keeps what the process knows of it (its deadline, its renewal loop); a copy has none of it.',
        fix: 'Pass the lease that locks.acquire, tryAcquire or withLock gave.',
      });
    }
    return lease;
  }

  /** Checks a key: a non-empty text of at most 191 characters. */
  private _check(key: string): void {
    if (typeof key !== 'string' || key.length === 0 || key.length > MAX_KEY_LENGTH) {
      throw new DeveloperError(
        'leyyo.lock.invalid-key',
        'A lock key is a text of 1 to 191 characters',
        {
          key: typeof key === 'string' ? key.slice(0, 64) : typeof key,
          length: typeof key === 'string' ? key.length : undefined,
          hint: "Keys are the record keys of the stores; 191 characters fit every primary key and index, MySQL's utf8mb4 ones too.",
          fix: "Name the thing the lock guards, short: 'invoice:42', 'relay:outbox'; hash a long one.",
        },
      );
    }
  }

  /** Checks a time in milliseconds: a whole number from `min`. */
  private _timeOf(option: string, value: number, min: number): number {
    if (!Number.isSafeInteger(value) || value < min) {
      throw new DeveloperError(
        'leyyo.lock.invalid-time',
        `${option} is a whole number of milliseconds from ${String(min)}`,
        {
          option,
          value,
          hint: 'Leases, waits and renewals are whole milliseconds.',
          fix: `Give ${option} as a whole number, e.g. 30000.`,
        },
      );
    }
    return value;
  }

  private _noStore(): DeveloperError {
    return new DeveloperError('leyyo.lock.no-store', 'Locks have no store', {
      hint: 'Locks are held in a store the application attaches, so every pod asks the same one.',
      fix: "import { recordsLockStore } from '@leyyo/lock-records';\nlocks.use(recordsLockStore({ store: 'main' }));\nIn a test: locks.use(memoryLockStore()) of @leyyo/lock-testing.",
    });
  }
}

/** The locks of the process: `locks.withLock('invoice:42', (lease) => work(lease.fence))`. */
export const locks: Locks = new LocksImpl();

// The step `lock` of `leyyo run core.schema`, the one deploy step of every package's schema.
schemaSteps.add({
  name: 'lock',
  plan: () => locks.planSchema(),
  apply: () => locks.applySchema(),
});

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.lock.locks', () => {
  locks.$testReset();
});
