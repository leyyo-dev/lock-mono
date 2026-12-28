import { setTimeout as sleep } from 'node:timers/promises';
import {
  type AttachWatch,
  config,
  createAttachWatch,
  deployment,
  DeveloperError,
  developerWarnings,
  logger,
  schemaSteps,
  ServiceUnavailableError,
  settings,
  testResets,
  timeLimits,
} from '@leyyo/core';
import { LockMemoryConfig } from './config/lock-memory.config.ts';
import { LockSchemaConfig } from './config/lock-schema.config.ts';
import { LockHeldError } from './lock-held.error.ts';
import { LockLostError } from './lock-lost.error.ts';
import { LockSettings } from './lock.settings.ts';
import { memoryLockStore } from './memory-store.ts';
import type { LockClock, LockStore } from './store.ts';
import { FQN } from './leyyo/namespace.ts';

/** The name of the lock store `locks` uses, and `locks.get()` answers without a name. */
export const LOCK_DEFAULT_NAME = 'main';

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
   * The default of 0 tries once, for at most `LockSettings.acquireTimeoutMs` (10 s).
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

/** How a lock store is attached: the exception of a memory store. */
export interface LockAttachOptions {
  /**
   * Lets a memory store run outside `development` and `test`, with the reason: every pod holds
   * its own locks, so pods never exclude each other. `LOCK_MEMORY_REASON` does the same for every
   * memory store.
   */
  readonly memory?: { readonly reason: string };
}

/** How `locks.attachMemory` makes a memory store. */
export interface LockMemoryOptions extends LockAttachOptions {
  /** The clock of the store; `Date.now` by default, `fakeLockClock()` of `@leyyo/lock-testing` in a lease test. */
  readonly clock?: LockClock;
}

/** What is done with locks: on the `main` store through `locks`, on another through `locks.get(name)`. */
export interface LockOperations {
  /**
   * Takes the lock of `key`, waiting up to `waitMs` for it to come free.
   * @throws {LockHeldError} when another holder kept it for the whole wait.
   * @throws {ServiceUnavailableError} when the store does not answer within the wait, or within
   * `LockSettings.acquireTimeoutMs` without one.
   * @throws {DeveloperError} `leyyo.lock.invalid-key`, `leyyo.lock.invalid-time`,
   * `leyyo.lock.memory-refused`.
   */
  acquire(key: string, options?: AcquireOptions): Promise<Lease>;
  /**
   * Takes the lock of `key` once: the lease, or `undefined` when another holder has it.
   * @throws {ServiceUnavailableError} when the store does not answer within
   * `LockSettings.acquireTimeoutMs`.
   */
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
}

/** The locks of one store, by its name in `locks`. */
export interface LockSpace extends LockOperations {
  /** Its name in `locks`. */
  readonly name: string;
  /** The name of its store, for logs: `memory`, `records:main`, `cache:main`. */
  readonly storeName: string;
}

/**
 * Locks of the process: a lease on a key, with a fence token, held in the stores the application
 * attaches by name: `LockRecords.create().configure({ store: 'main' }).attach()` of
 * `@leyyo/lock-records`, then `locks.withLock('invoice:42', work)` on `main`, or
 * `locks.get('audit').withLock(...)` on another. `renew`, `release`, `check` and `keepAlive` go
 * to the store that gave the lease.
 */
export interface Locks extends LockOperations {
  /** Whether a `main` store is attached (a memory one included). */
  readonly isConfigured: boolean;
  /** The names of the attached stores. */
  readonly names: readonly string[];
  /**
   * The locks of a store (`main` by default). Without an attached `main`, a memory store is made
   * for it: a developer warning in `development` and `test`, refused elsewhere without a reason.
   * @throws {DeveloperError} `leyyo.lock.unknown` for another name never attached;
   * `leyyo.lock.memory-refused` when the memory `main` is made here outside `development` and
   * `test` without a reason (once the config is loaded; before it the check waits for the start
   * or the first acquire). A refused `main` is not kept.
   */
  get(name?: string): LockSpace;
  /** The locks of a store, or `undefined`; makes none. */
  find(name?: string): LockSpace | undefined;
  /**
   * Adds a store; the setups of the store packages call it
   * (`LockRecords.create(name).configure({ store }).attach()`). Only the application attaches.
   * @throws {DeveloperError} `leyyo.lock.name-taken` for a name attached before;
   * `leyyo.lock.invalid-name` for a name that is not kebab-case.
   */
  attach(name: string, store: LockStore, options?: LockAttachOptions): LockSpace;
  /**
   * Adds a memory store (tests, scripts, one pod); `locks.get()` makes `main` so by itself.
   * @throws {DeveloperError} the errors of `attach`.
   */
  attachMemory(name?: string, options?: LockMemoryOptions): LockSpace;
  /** What the schema step `lock` would make, for every store. */
  planSchema(): Promise<readonly string[]>;
  /** Makes the table or collection of every store that has one. */
  applySchema(): Promise<void>;
  /**
   * Opens every store, making its schema first when `LockSchemaConfig.onStart` (or
   * `SCHEMA_ON_START`) says so, a memory store checked against the environment; `LockHost` calls
   * it when the application gets ready. A process that never starts its locks is checked at the
   * first acquire of a memory store instead; either way each store is checked, and logged, once.
   * @throws {DeveloperError} `leyyo.lock.memory-refused` for a memory store outside `development`
   * and `test` without a reason.
   */
  start(): Promise<void>;
  /**
   * Waits for the stores attached since `start`, whose open began as they were attached; `LockHost`
   * calls it with the checks of the start (`verify`), so a store attached inside a hook of the
   * start that cannot open stops the start, as in `start`. One attached while the application
   * runs is opened at once, its failure logged as an error, and its next lock tries again.
   * @throws {unknown} what the open of such a store threw.
   */
  startLate(): Promise<void>;
  /** Stops every renewal loop; their leases end by themselves. `LockHost` calls it at shutdown. */
  stop(): void;
  /** Only for tests: forgets every store and stops every renewal loop. */
  $testReset(): void;
}

/** The largest delay a Node.js timer can represent. */
const MAX_TIMER_MS = 2_147_483_647;
/** The longest key; it fits a primary key of every SQL store (MySQL's utf8mb4 index limit). */
const MAX_KEY_LENGTH = 191;

const log = logger.named(FQN.of('Locks'));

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

  constructor(
    readonly space: LockSpaceImpl,
    key: string,
    fence: number,
    leaseMs: number,
    sentAt: number,
  ) {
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

/** One try of an acquire; abandoned once its time ran out before the store answered. */
interface AcquireAttempt {
  isAbandoned: boolean;
}

/** The locks of one attached store. */
class LockSpaceImpl implements LockSpace {
  private _opening: Promise<LockStore> | undefined;
  private readonly _renewing = new Set<LeaseImpl>();

  constructor(
    readonly name: string,
    readonly store: LockStore,
    readonly options: LockAttachOptions,
    /** Given to a memory store only: checks it against the environment, once. */
    private readonly _checkMemory?: (space: LockSpaceImpl) => void,
  ) {}

  get isMemory(): boolean {
    return this._checkMemory !== undefined;
  }

  get storeName(): string {
    return this.store.name;
  }

  async acquire(key: string, options: AcquireOptions = {}): Promise<Lease> {
    const waitMs = this._timeOf('waitMs', options.waitMs ?? 0, 0);
    if (waitMs === 0) {
      const lease = await this.tryAcquire(key, options);
      if (lease === undefined) {
        throw new LockHeldError({ key, waitMs });
      }
      return lease;
    }
    const until = performance.now() + Math.min(waitMs, MAX_TIMER_MS);
    // Once the store answered "held" in this acquire, a retry that runs out of the wait is a held
    // key, not an unavailable store: every store call answered, the last one only had less time.
    let isHeld = false;
    for (;;) {
      const attempt: AcquireAttempt = { isAbandoned: false };
      const acquiring = this._tryAcquire(key, options, attempt, until);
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
      const lease = await acquiring;
      if (lease !== undefined) {
        return lease;
      }
      isHeld = true;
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
    const timeoutMs = this._timeOf(
      'acquireTimeoutMs',
      settings.get(LockSettings).acquireTimeoutMs,
      1,
    );
    const attempt: AcquireAttempt = { isAbandoned: false };
    const acquiring = this._tryAcquire(key, options, attempt);
    if (await timeLimits.outlasts(acquiring, Math.min(timeoutMs, MAX_TIMER_MS))) {
      this._abandon(acquiring, attempt);
      throw new ServiceUnavailableError('The lock store did not confirm acquisition in time', {
        key,
        timeoutMs,
      });
    }
    return acquiring;
  }

  private async _tryAcquire(
    key: string,
    options: Omit<AcquireOptions, 'waitMs'>,
    attempt: AcquireAttempt,
    deadline?: number,
  ): Promise<Lease | undefined> {
    this._check(key);
    // A process that never starts its locks has no start to fail at: the first acquire checks.
    this._checkMemory?.(this);
    const leaseMs = this._timeOf(
      'leaseMs',
      options.leaseMs ?? settings.get(LockSettings).leaseMs,
      1,
    );
    const expired = (): boolean =>
      attempt.isAbandoned || (deadline !== undefined && performance.now() >= deadline);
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
    const lease = new LeaseImpl(this, key, fence, leaseMs, sentAt);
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

  /**
   * Opens the store, its schema made first when `isOnStart` says so (only a store with a schema
   * of its own asks the config, so a store of a test needs none).
   */
  async open(isOnStart: boolean): Promise<void> {
    if (isOnStart && this._opening !== undefined) {
      // Opened by a lock taken before the start: the schema is made all the same.
      await this.store.applySchema?.();
    }
    await this._open(isOnStart);
    log.info('started', { locks: this.name, store: this.store.name });
  }

  /** Stops every renewal loop of this store. */
  stop(): void {
    for (const lease of [...this._renewing]) {
      lease.stopRenewal?.();
    }
    this._renewing.clear();
  }

  /**
   * Called when an acquire ran out of time while its store call was still pending: the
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

  /**
   * The store, opened once; concurrent first uses share one open. With `isOnStart` its schema is
   * made first, inside the same promise: a lock taken while a store attached late is being opened
   * waits for the table too.
   */
  private _open(isOnStart = false): Promise<LockStore> {
    const store = this.store;
    const schema = isOnStart ? store.applySchema?.bind(store) : undefined;
    this._opening ??= (
      schema === undefined ? store.open() : schema().then(() => store.open())
    ).then(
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
    if (!(lease instanceof LeaseImpl) || lease.space !== this) {
      throw new DeveloperError('leyyo.lock.foreign-lease', 'The lease was not made by locks', {
        key: lease.key,
        hint: 'A lease keeps what the process knows of it (its deadline, its renewal loop); a copy has none of it.',
        fix: 'Pass the lease that acquire, tryAcquire or withLock gave, to the locks of the same store (locks routes it there itself).',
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
}

const NAME = /^[a-z][a-z0-9-]{0,62}$/;

class LocksImpl implements Locks {
  private readonly _spaces = new Map<string, LockSpaceImpl>();
  /** Set by `start`: a memory store made since is checked when it is made, and opened then. */
  private _isStarted = false;
  /** Between `start` and `stop`: a store attached meanwhile is opened as it is attached. */
  private _isOpening = false;
  /** The memory stores that passed the check: each is checked, and logged, once. */
  private readonly _memoryChecked = new WeakSet<LockSpaceImpl>();
  private readonly _ensureMemory = (space: LockSpaceImpl): void => {
    this._checkMemory(space);
  };
  /** The opens of the stores attached since `start` (`createAttachWatch` of `@leyyo/core`). */
  private readonly _watch: AttachWatch<LockSpaceImpl> = createAttachWatch<LockSpaceImpl>();

  get isConfigured(): boolean {
    return this._spaces.has(LOCK_DEFAULT_NAME);
  }

  get names(): readonly string[] {
    return [...this._spaces.keys()];
  }

  get(name = LOCK_DEFAULT_NAME): LockSpace {
    return this._get(name);
  }

  find(name = LOCK_DEFAULT_NAME): LockSpace | undefined {
    return this._spaces.get(name);
  }

  attach(name: string, store: LockStore, options: LockAttachOptions = {}): LockSpace {
    return this._add(name, store, options, false);
  }

  attachMemory(name = LOCK_DEFAULT_NAME, options: LockMemoryOptions = {}): LockSpace {
    const { clock, ...attach } = options;
    return this._add(name, memoryLockStore(clock === undefined ? {} : { clock }), attach, true);
  }

  acquire(key: string, options?: AcquireOptions): Promise<Lease> {
    return this._main().then((space) => space.acquire(key, options));
  }

  tryAcquire(key: string, options?: Omit<AcquireOptions, 'waitMs'>): Promise<Lease | undefined> {
    return this._main().then((space) => space.tryAcquire(key, options));
  }

  renew(lease: Lease, leaseMs?: number): Promise<void> {
    return this._spaceOf(lease).renew(lease, leaseMs);
  }

  release(lease: Lease): Promise<void> {
    return this._spaceOf(lease).release(lease);
  }

  check(lease: Lease): Promise<void> {
    return this._spaceOf(lease).check(lease);
  }

  keepAlive(lease: Lease, everyMs?: number): StopRenewal {
    return this._spaceOf(lease).keepAlive(lease, everyMs);
  }

  withLock<T>(
    key: string,
    work: (lease: Lease) => Promise<T>,
    options?: WithLockOptions,
  ): Promise<T> {
    return this._main().then((space) => space.withLock(key, work, options));
  }

  async planSchema(): Promise<readonly string[]> {
    const lines: string[] = [];
    for (const store of this._stores()) {
      lines.push(...((await store.planSchema?.()) ?? []));
    }
    return lines;
  }

  async applySchema(): Promise<void> {
    for (const store of this._stores()) {
      await store.applySchema?.();
    }
  }

  async start(): Promise<void> {
    const spaces = [...this._spaces.values()];
    for (const space of spaces) {
      if (space.isMemory) {
        this._checkMemory(space);
      }
    }
    // From here on a store is opened as it is attached (record-39).
    this._watch.begin();
    this._isStarted = true;
    this._isOpening = true;
    for (const space of spaces) {
      await space.open(this._isOnStart(space));
    }
  }

  async startLate(): Promise<void> {
    await this._watch.settle();
  }

  stop(): void {
    // A store attached from here on waits for the next start, or for its first lock.
    this._isOpening = false;
    this._watch.unwatch();
    for (const space of this._spaces.values()) {
      space.stop();
    }
  }

  $testReset(): void {
    this.stop();
    this._spaces.clear();
    this._isStarted = false;
    this._watch.$testReset();
  }

  /**
   * Whether the start makes the schema of the store first. Only a store with a schema of its own
   * asks the config, so a store of a test needs none.
   */
  private _isOnStart(space: LockSpaceImpl): boolean {
    return (
      space.store.applySchema !== undefined &&
      schemaSteps.isOnStart(config.get(LockSchemaConfig).onStart)
    );
  }

  /**
   * Opens a store attached after `start` as the start opens the others, its schema first where the
   * config says so. `startLate` waits for it during the start; after it a failure is logged as an
   * error, never thrown into the caller of `attach()`, and the next lock of the store tries again.
   */
  private _openLate(space: LockSpaceImpl): void {
    // Begun before `attach()` returns, so a lock taken right after it waits for this open; what
    // the config throws rejects it like a failed open.
    const opening = (async (): Promise<void> => space.open(this._isOnStart(space)))();
    this._watch.late(opening, (e) => {
      log.error('a lock store attached after the start failed to open', e, {
        locks: space.name,
        store: space.store.name,
      });
    });
  }

  /** The `main` store as a promise, so a refused memory `main` rejects like every lock call. */
  private _main(): Promise<LockSpaceImpl> {
    // A throw in the executor rejects the promise.
    return new Promise((resolve) => {
      resolve(this._get(LOCK_DEFAULT_NAME));
    });
  }

  private _get(name: string): LockSpaceImpl {
    const found = this._spaces.get(name);
    if (found !== undefined) {
      return found;
    }
    if (name !== LOCK_DEFAULT_NAME) {
      throw new DeveloperError('leyyo.lock.unknown', `No lock store ${name}`, {
        name,
        known: this.names,
        fix: `Attach it at start, e.g. LockRecords.create('${name}').configure({ store: 'main' }).attach() of @leyyo/lock-records.`,
      });
    }
    // The memory `main` made by its first lock: checked before it is kept, so a refused one fails
    // the call that made it and holds nothing.
    const space = new LockSpaceImpl(name, memoryLockStore(), {}, this._ensureMemory);
    this._checkMemory(space);
    this._spaces.set(name, space);
    return space;
  }

  /** The store that gave the lease. */
  private _spaceOf(lease: Lease): LockSpaceImpl {
    if (!(lease instanceof LeaseImpl)) {
      throw new DeveloperError('leyyo.lock.foreign-lease', 'The lease was not made by locks', {
        key: lease.key,
        hint: 'A lease keeps what the process knows of it (its deadline, its renewal loop); a copy has none of it.',
        fix: 'Pass the lease that locks.acquire, tryAcquire or withLock gave.',
      });
    }
    return lease.space;
  }

  private _add(
    name: string,
    store: LockStore,
    options: LockAttachOptions,
    isMemory: boolean,
  ): LockSpaceImpl {
    if (!NAME.test(name)) {
      throw new DeveloperError(
        'leyyo.lock.invalid-name',
        `The lock store name ${name} is not kebab-case`,
        {
          name,
          fix: "Name it in lowercase kebab-case, e.g. 'audit'.",
        },
      );
    }
    if (this._spaces.has(name)) {
      throw new DeveloperError(
        'leyyo.lock.name-taken',
        `The lock store ${name} is attached already`,
        {
          name,
          store: store.name,
          hint: 'One store holds the locks of a name, so every holder of a key asks the same one.',
          fix: 'Attach each lock store once, with a name of its own.',
        },
      );
    }
    const space = new LockSpaceImpl(
      name,
      store,
      options,
      isMemory ? this._ensureMemory : undefined,
    );
    if (this._isStarted && isMemory) {
      // A memory store attached after the start: checked here, so a refused one fails the call
      // that attached it and is never kept.
      this._checkMemory(space);
    }
    this._spaces.set(name, space);
    if (this._isOpening) {
      this._openLate(space);
    }
    return space;
  }

  /**
   * A warning in `development` and `test`, a reason everywhere else. Each store is checked, and
   * logged, once, whichever comes first: the start or its first acquire.
   */
  private _checkMemory(space: LockSpaceImpl): void {
    if (this._memoryChecked.has(space)) {
      return;
    }
    const environment = deployment.environment;
    if (environment === 'development' || environment === 'test') {
      developerWarnings.warn('leyyo.lock.memory', `The locks of ${space.name} are held in memory`, {
        locks: space.name,
        hint: 'A memory store holds the locks of one process: pods never exclude each other; outside development and test it needs a reason.',
        fix: `Attach a store: LockRecords.create('${space.name}').configure({ store: 'main' }).attach() of @leyyo/lock-records, or LockCache.create('${space.name}').configure({ cache: 'main' }).attach() of @leyyo/lock-cache.`,
      });
      this._memoryChecked.add(space);
      return;
    }
    if (!config.isLoaded) {
      // A lock before the config stage: the variable cannot be read yet, so the check waits for
      // the start or for the first acquire after it.
      return;
    }
    // The option first, the variable second; an empty text of one never hides the other.
    const reason = [space.options.memory?.reason, config.get(LockMemoryConfig).reason].find(
      (i) => typeof i === 'string' && i.trim() !== '',
    );
    if (reason === undefined) {
      throw new DeveloperError(
        'leyyo.lock.memory-refused',
        `The locks of ${space.name} would be held in memory in ${environment}`,
        {
          locks: space.name,
          environment,
          hint: 'A memory store holds the locks of one process, so two pods take the same key at once; it runs outside development and test only with a stated reason (one pod, a demo).',
          fix: `For an application that runs one pod, state why memory is fine; one line is enough:\nLOCK_MEMORY_REASON='one pod'\n(or locks.attachMemory('${space.name}', { memory: { reason: 'one pod' } })). With several pods, attach a shared store: LockRecords.create('${space.name}').configure({ store: 'main' }).attach().`,
        },
      );
    }
    developerWarnings.warn(
      'leyyo.lock.memory.exception',
      `The locks of ${space.name} are held in memory in ${environment}`,
      {
        locks: space.name,
        environment,
        reason,
        hint: 'The reason is taken as given and cannot be checked. A memory store holds the locks of one process, so two pods take the same key at once.',
      },
    );
    this._memoryChecked.add(space);
  }

  private _stores(): LockStore[] {
    return [...this._spaces.values()].filter((s) => !s.isMemory).map((s) => s.store);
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
