import { setTimeout as sleep } from 'node:timers/promises';
import {
  config,
  DeveloperError,
  logger,
  schemaSteps,
  ServiceUnavailableError,
  settings,
  testResets,
  timeLimits,
} from '@leyyo/core';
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
   * renewal got through; the reason is a `LockLostError`) or when release begins.
   */
  readonly signal: AbortSignal;
}

/** How `acquire` takes a lock. */
export interface AcquireOptions {
  /** How long a lease holds, in milliseconds; `LockSettings.leaseMs` (30 s) by default. */
  readonly leaseMs?: number;
  /**
   * Total time to wait for an acquisition, including store calls, in milliseconds.
   * The default of 0 tries once without adding an acquisition deadline.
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
   * @throws {ServiceUnavailableError} when the store does not answer within a positive wait.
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
   * Ends the local lease and stops renewal immediately, then asks the store to free the lock.
   * @throws {LockLostError} when another holder took the key since: work done under the lease may
   * have overlapped with that holder's.
   * @throws {ServiceUnavailableError} when release is not confirmed within the lease duration.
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

/** The largest delay a Node.js timer can represent. */
const MAX_TIMER_MS = 2_147_483_647;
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
  renewing: Promise<void> | undefined;
  /** Set once the owner began `release`; a renewal that fails after it is not a loss. */
  isReleased = false;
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

/** One try of an acquire with a wait; abandoned once the wait ran out before the store answered. */
interface AcquireAttempt {
  isAbandoned: boolean;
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
    const until = waitMs === 0 ? undefined : performance.now() + Math.min(waitMs, MAX_TIMER_MS);
    // Once the store answered "held" in this acquire, a retry that runs out of the wait is a held
    // key, not an unavailable store: every store call answered, the last one only had less time.
    let isHeld = false;
    for (;;) {
      const attempt: AcquireAttempt = { isAbandoned: false };
      const acquiring = this._tryAcquire(key, options, until, attempt);
      if (until !== undefined) {
        const remaining = Math.max(1, Math.ceil(until - performance.now()));
        if (await timeLimits.outlasts(acquiring, remaining)) {
          this._abandon(acquiring, attempt);
          if (isHeld) {
            throw new LockHeldError({ key, waitMs });
          }
          throw new ServiceUnavailableError('The lock store did not confirm acquisition in time', {
            key,
            waitMs,
          });
        }
      }
      const lease = await acquiring;
      if (lease !== undefined) {
        return lease;
      }
      isHeld = true;
      const left = until === undefined ? 0 : until - performance.now();
      if (left <= 0) {
        throw new LockHeldError({ key, waitMs });
      }
      await sleep(Math.min(left, Math.max(1, settings.get(LockSettings).retryMs)));
    }
  }

  tryAcquire(
    key: string,
    options: Omit<AcquireOptions, 'waitMs'> = {},
  ): Promise<Lease | undefined> {
    return this._tryAcquire(key, options);
  }

  private async _tryAcquire(
    key: string,
    options: Omit<AcquireOptions, 'waitMs'>,
    deadline?: number,
    attempt?: AcquireAttempt,
  ): Promise<Lease | undefined> {
    this._check(key);
    const leaseMs = this._timeOf(
      'leaseMs',
      options.leaseMs ?? settings.get(LockSettings).leaseMs,
      1,
    );
    const expired = (): boolean =>
      attempt?.isAbandoned === true || (deadline !== undefined && performance.now() >= deadline);
    if (expired()) {
      return undefined;
    }
    const store = await this._open();
    if (expired()) {
      return undefined;
    }
    const sentAt = performance.now();
    const fence = await store.acquire(key, leaseMs);
    if (fence === undefined) {
      return undefined;
    }
    const lease = new LeaseImpl(key, fence, leaseMs, sentAt);
    if (!expired() && performance.now() < lease.deadline) {
      return lease;
    }
    // A reply can arrive after this pod's safe lease window. Free only that fence if it remains.
    void Promise.resolve()
      .then(() => store.release(key, fence))
      .catch((e: unknown) => {
        log.warn('a lock received after local expiry could not be freed', e, { key, fence });
      });
    return undefined;
  }

  async renew(lease: Lease, leaseMs?: number): Promise<void> {
    const own = this._own(lease);
    const ms = this._timeOf('leaseMs', leaseMs ?? own.leaseMs, 1);
    this._ensureLive(own);
    const previous = own.renewing;
    const renewing =
      previous === undefined
        ? this._renewOnStore(own, ms)
        : previous.catch(() => undefined).then(() => this._renewOnStore(own, ms));
    own.renewing = renewing;
    try {
      await renewing;
    } finally {
      if (own.renewing === renewing) {
        own.renewing = undefined;
      }
    }
  }

  private async _renewOnStore(own: LeaseImpl, ms: number): Promise<void> {
    this._ensureLive(own);
    const store = await this._open();
    this._ensureLive(own);
    const sentAt = performance.now();
    const renewedUntil = sentAt + ms;
    const remaining = Math.max(1, Math.ceil(Math.min(own.deadline, renewedUntil) - sentAt));
    const renewal = store.renew(own.key, own.fence, ms);
    if (await timeLimits.outlasts(renewal, remaining)) {
      // The lease is lost here; a renewal the store confirms later would hold the key for nobody.
      this._freeLate(store, own, renewal);
      const error = this._lost(own);
      own.end(error);
      throw error;
    }
    if (!(await renewal)) {
      const error = this._lost(own);
      own.end(error);
      throw error;
    }
    if (
      performance.now() >= renewedUntil ||
      own.signal.aborted ||
      performance.now() >= own.deadline
    ) {
      // Confirmed after the lease ended here (passed, released or lost): free the renewed fence.
      this._freeLate(store, own, renewal);
    }
    this._ensureLive(own);
    if (performance.now() >= renewedUntil) {
      const error = this._lost(own);
      own.end(error);
      throw error;
    }
    own.deadline = renewedUntil;
  }

  /**
   * Frees, best effort, the fence of a renewal that the store confirms after the lease ended in
   * this process; a renewal that fails needs nothing.
   */
  private _freeLate(store: LockStore, own: LeaseImpl, renewal: Promise<boolean>): void {
    void renewal
      .then(async (isRenewed) => {
        if (isRenewed) {
          await store.release(own.key, own.fence);
        }
      })
      .catch((e: unknown) => {
        log.warn('a renewal confirmed after the lease ended could not be freed', e, {
          key: own.key,
          fence: own.fence,
        });
      });
  }

  async release(lease: Lease): Promise<void> {
    const own = this._own(lease);
    own.isReleased = true;
    const error = this._lost(own);
    own.end(error);
    const timeoutMs = Math.min(own.leaseMs, MAX_TIMER_MS);
    const releasing = this._open().then((store) => store.release(own.key, own.fence));
    if (await timeLimits.outlasts(releasing, timeoutMs)) {
      throw new ServiceUnavailableError('The lock store did not confirm release in time', {
        key: own.key,
        fence: own.fence,
        timeoutMs,
      });
    }
    if (!(await releasing)) {
      throw error;
    }
  }

  async check(lease: Lease): Promise<void> {
    const own = this._own(lease);
    this._ensureLive(own);
    const store = await this._open();
    this._ensureLive(own);
    const remaining = Math.max(1, Math.ceil(own.deadline - performance.now()));
    const checking = store.holder(own.key);
    if (await timeLimits.outlasts(checking, Math.min(remaining, MAX_TIMER_MS))) {
      this._ensureLive(own);
      // A concurrent renewal can keep the lease live without confirming this holder check.
      throw new ServiceUnavailableError('The lock store did not confirm the holder in time', {
        key: own.key,
        fence: own.fence,
      });
    }
    const holder = await checking;
    this._ensureLive(own);
    if (holder !== own.fence) {
      const error = this._lost(own);
      own.end(error);
      throw error;
    }
  }

  keepAlive(lease: Lease, everyMs?: number): StopRenewal {
    const own = this._own(lease);
    this._ensureLive(own);
    const ms = this._timeOf('renewEveryMs', everyMs ?? Math.max(1, Math.floor(own.leaseMs / 3)), 1);
    own.stopRenewal?.();
    // A plain timer on purpose, not `backgroundWork.every`: it lives only while the work runs, and
    // on an isolate a loop of `backgroundWork` runs only at the next tick, after the lease ended.
    const timer = setInterval(() => {
      if (own.renewing === undefined) {
        void this._renewOnce(own);
      }
    }, ms);
    timer.unref();
    const stop = (): void => {
      if (own.stopRenewal !== stop) {
        return;
      }
      clearInterval(timer);
      this._renewing.delete(own);
      own.stopRenewal = undefined;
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
    const renewEveryMs =
      options.renewEveryMs === undefined
        ? undefined
        : this._timeOf('renewEveryMs', options.renewEveryMs, 1);
    const lease = await this.acquire(key, options);
    let result: T;
    try {
      this.keepAlive(lease, renewEveryMs);
      result = await work(lease);
    } catch (e) {
      await this.release(lease).catch((released: unknown) => {
        if (released instanceof LockLostError) {
          log.warn('the lock of failed work was lost before its release', released);
        } else {
          log.warn('the release of the lock of failed work was not confirmed', released);
        }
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

  /**
   * Called when an acquire with a wait ran out of time while its store call was still pending: the
   * attempt hands out no lease any more, and a lease it settled with anyway is freed at once.
   */
  private _abandon(acquiring: Promise<Lease | undefined>, attempt: AcquireAttempt): void {
    attempt.isAbandoned = true;
    void acquiring.then(
      async (lease) => {
        if (lease === undefined) {
          return;
        }
        await this.release(lease).catch((e: unknown) => {
          log.warn('a lock acquired after its wait ended could not be freed', e, {
            key: lease.key,
            fence: lease.fence,
          });
        });
      },
      () => undefined,
    );
  }

  /** One renewal of the loop: a lost lock or an ended lease aborts the lease's signal. */
  private async _renewOnce(lease: LeaseImpl): Promise<void> {
    try {
      await this.renew(lease);
    } catch (e) {
      if (lease.isReleased) {
        // The owner began the release while this renewal ran: the lease ended, it was not lost.
        this._renewing.delete(lease);
        return;
      }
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
