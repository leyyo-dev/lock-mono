import { BaseError, DeveloperError, logger } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('CacheLockStore'));

/** The waits between two rounds while Redis cannot be reached: 250 ms up to 2 s. */
const WAITS = { firstMs: 250, mostMs: 2_000 } as const;

/** How many are tried in one round: during an outage, all a wait costs, however many are open. */
const ROUND_SIZE = 16;

/** How many first tries may run at once; more go straight to the loop. */
const MOST_FIRST = 64;

/** How many may be open; above it the oldest is given up and its lock ends with its lease. */
const MOST_OPEN = 10_000;

/** The errors of node-redis (by class) and ioredis (by name) with which Redis itself answered. */
const REPLIES: ReadonlySet<string> = new Set([
  'BlobError',
  'ErrorReply',
  'ReplyError',
  'SimpleError',
]);

/** An acquire to take back. */
interface Entry {
  readonly key: string;
  readonly token: string;
  readonly leaseMs: number;
  /**
   * When the tries end: a lease after the first of the error replies of Redis in a row. A try
   * without any answer forgets it, as Redis is away again.
   */
  endsAt?: number | undefined;
}

/** How a try ended: `over` with the lease, `closed` when the connection has no client any more. */
type Outcome = 'answered' | 'failed' | 'over' | 'closed';

/**
 * The acquires of a store whose answer never came: each is taken back until Redis answered once.
 * No lease bounds it while Redis is away, as a client may send the acquire only after the outage
 * (ioredis keeps it) and the lease starts there; once Redis answers with errors (no permission), it
 * does. Each is tried at once, 64 of them at the same time; the others and those that failed share
 * one loop, which ends when none is left or the connection is closed.
 */
export class TakeBacks {
  private readonly _free: (key: string, token: string) => Promise<unknown>;
  /** The open ones, the next to try first. */
  private readonly _open = new Set<Entry>();
  private _isRunning = false;
  private _firstTries = 0;
  /** What the log was told of the running loop. */
  private _isAwayTold = false;
  private _isDropTold = false;
  /** Those the running loop gave up as their leases were over, and the last of them. */
  private _overCount = 0;
  private _over: { readonly key: string; readonly error: unknown } | undefined;

  /** `free` frees the key while the token holds it; it throws while Redis gives no answer. */
  constructor(free: (key: string, token: string) => Promise<unknown>) {
    this._free = free;
  }

  /** Takes the acquire of the token back: at once, else in the loop. */
  add(key: string, token: string, leaseMs: number): void {
    const entry: Entry = { key, token, leaseMs };
    if (this._firstTries >= MOST_FIRST) {
      this._queue(entry);
    } else {
      void this._first(entry);
    }
  }

  private async _first(entry: Entry): Promise<void> {
    this._firstTries++;
    const outcome = await this._try(entry);
    this._firstTries--;
    if (outcome === 'failed') {
      this._queue(entry);
      this._tellAway();
    }
  }

  private _queue(entry: Entry): void {
    const [oldest] = this._open;
    if (oldest !== undefined && this._open.size >= MOST_OPEN) {
      this._open.delete(oldest);
      if (!this._isDropTold) {
        this._isDropTold = true;
        log.warn(
          'too many locks to free after acquires without an answer; the oldest are left to their leases',
          {
            most: MOST_OPEN,
          },
        );
      }
    }
    this._open.add(entry);
    if (!this._isRunning) {
      void this._run();
    }
  }

  private async _run(): Promise<void> {
    this._isRunning = true;
    let waitMs: number = WAITS.firstMs;
    while (this._open.size > 0) {
      await this._pause(waitMs);
      const outcomes = await this._round();
      if (outcomes.includes('closed')) {
        this._open.clear();
      }
      if (outcomes.includes('failed')) {
        this._tellAway();
      }
      waitMs = outcomes.some((o) => o === 'answered' || o === 'over')
        ? 0
        : Math.min(Math.max(waitMs * 2, WAITS.firstMs), WAITS.mostMs);
    }
    if (this._over !== undefined) {
      log.warn(
        'locks whose acquire got no answer could not be freed; their leases end them',
        this._over.error,
        { count: this._overCount, key: this._over.key },
      );
    }
    this._isRunning = false;
    this._isAwayTold = false;
    this._isDropTold = false;
    this._overCount = 0;
    this._over = undefined;
  }

  private _tellAway(): void {
    if (!this._isAwayTold) {
      this._isAwayTold = true;
      log.warn('locks whose acquire got no answer are not freed yet; tried until Redis answers');
    }
  }

  /** Tries the next ones; those that failed go to the end, so a dead shard holds up no other. */
  private _round(): Promise<Outcome[]> {
    return Promise.all(
      [...this._open.values().take(ROUND_SIZE)].map(async (entry) => {
        const outcome = await this._try(entry);
        // One dropped above the cap meanwhile stays out.
        if (this._open.delete(entry) && outcome === 'failed') {
          this._open.add(entry);
        }
        return outcome;
      }),
    );
  }

  private async _try(entry: Entry): Promise<Outcome> {
    try {
      await this._free(entry.key, entry.token);
      return 'answered';
    } catch (e) {
      if (e instanceof DeveloperError) {
        return 'closed';
      }
      entry.endsAt = this._isReply(e)
        ? (entry.endsAt ?? performance.now() + entry.leaseMs)
        : undefined;
      if (entry.endsAt === undefined || performance.now() < entry.endsAt) {
        return 'failed';
      }
      this._overCount++;
      this._over = { key: entry.key, error: e };
      return 'over';
    }
  }

  /** Whether the error of the cache layer was made from an error reply of Redis. */
  private _isReply(e: unknown): boolean {
    const cause = e instanceof BaseError ? e.$causes[0] : undefined;
    return cause !== undefined && (REPLIES.has(cause.constructor.name) || REPLIES.has(cause.name));
  }

  private _pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, ms).unref();
    });
  }
}
