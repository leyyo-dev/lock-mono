import { randomUUID } from 'node:crypto';
import { BaseError, container, DeveloperError, timeLimits, Token } from '@leyyo/core';
import { cache, CacheBase, CacheTimeoutError, CacheUnavailableError } from '@leyyo/cache';
import type { LockStore } from '@leyyo/lock';
import { TakeBacks } from './take-backs.ts';

/** A cache connection, given by its name in `cache`, a DI token or the object itself (`prv.6.3`). */
export type CacheRef = string | Token<CacheBase> | CacheBase;

/** Runs a Lua script on the client of a Redis driver: its keys and its arguments. */
type Evaluate = (
  script: string,
  keys: readonly string[],
  args: readonly string[],
) => Promise<unknown>;

/** The `eval` of node-redis 4 and later, a client or a cluster. */
interface NodeRedisClient {
  eval(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
}

/** The `eval` of ioredis, a client or a cluster. */
interface IoredisClient {
  eval(script: string, numKeys: number, ...keysAndArgs: string[]): Promise<unknown>;
}

/** Whether the value is a cache connection; narrows to `CacheBase` with its unknown parameters. */
const isCache = (value: unknown): value is CacheBase => value instanceof CacheBase;

/**
 * How long the mark of an acquire that was taken back is kept, in milliseconds: 10 minutes, far
 * longer than a client keeps a command it sends again.
 */
const TAKEN_BACK_KEEP_MS = 600_000;

/**
 * Takes KEYS[1] for ARGV[1] ms with `SET NX PX` unless it is held, with a fence above the last one
 * (KEYS[2]) and above the time of the server in microseconds, so a fence still rises after a
 * restart lost both keys. The fence or nil. Lua numbers are doubles; a time in microseconds is
 * exact in them, and `%.0f` writes it without an exponent. KEYS[3] says which acquire took it (its
 * token ARGV[3] and the fence): the same acquire sent twice by its client gets its fence again. One that
 * was taken back before it ran (KEYS[4]) takes nothing.
 */
const ACQUIRE = `
local held = redis.call('GET', KEYS[1])
if held then
  if redis.call('GET', KEYS[3]) == ARGV[3] .. ':' .. held then return held end
  return false
end
if redis.call('EXISTS', KEYS[4]) == 1 then return false end
local t = redis.call('TIME')
local fence = tonumber(t[1]) * 1000000 + tonumber(t[2])
local last = tonumber(redis.call('GET', KEYS[2]) or '0')
if last >= fence then fence = last + 1 end
local text = string.format('%.0f', fence)
if not redis.call('SET', KEYS[1], text, 'NX', 'PX', ARGV[1]) then return false end
redis.call('SET', KEYS[2], text, 'PX', ARGV[2])
redis.call('SET', KEYS[3], ARGV[3] .. ':' .. text, 'PX', ARGV[1])
return text`;

/**
 * Frees KEYS[1] while the acquire of the token ARGV[1] holds it (KEYS[3]), and marks the acquire
 * (KEYS[4]): its client may still send it, also after this script. The mark comes last, as a full
 * Redis refuses a `SET` unless the script freed something before. 1 or 0.
 */
const TAKE_BACK = `
local freed = 0
local held = redis.call('GET', KEYS[1])
if held and redis.call('GET', KEYS[3]) == ARGV[1] .. ':' .. held then
  redis.call('DEL', KEYS[1], KEYS[3])
  freed = 1
end
redis.call('SET', KEYS[4], '1', 'PX', ${String(TAKEN_BACK_KEEP_MS)})
return freed`;

/** Holds KEYS[1] ARGV[2] ms longer while it holds the fence ARGV[1]; 1 or 0. */
const RENEW = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
  return 1
end
return 0`;

/**
 * Frees KEYS[1] while it holds the fence ARGV[1]. A key whose lease ended is gone; it counts as
 * freed while the last fence (KEYS[2]) is still ARGV[1], since nobody took it since. 1 or 0.
 */
const RELEASE = `
local held = redis.call('GET', KEYS[1])
if held == ARGV[1] then
  redis.call('DEL', KEYS[1], KEYS[3])
  return 1
end
if not held and redis.call('GET', KEYS[2]) == ARGV[1] then return 1 end
return 0`;

/**
 * How long the last fence of a key is kept after its acquire, in milliseconds: a day. A fence
 * also counts the time of the server, so a fence forgotten after it never lets one go back.
 */
const FENCE_KEEP_MS = 86_400_000;

/** The default of `commandTimeoutMs`: 2 seconds, as of the cache layer. */
const COMMAND_TIMEOUT_MS = 2_000;

/**
 * The errors of a script that surely took no lock: node-redis (by class) and ioredis (by name, or
 * by text) say that Redis answered with an error, or that the script was never sent. Any other one
 * leaves it open, as Redis may have run the script.
 */
const NOT_TAKEN: ReadonlySet<string> = new Set([
  'BlobError',
  'ClientClosedError',
  'ClientOfflineError',
  'CommandTimeoutDuringMaintenanceError',
  'ErrorReply',
  'ReplyError',
  'SimpleError',
  'TimeoutError',
]);
const NOT_SENT = "Stream isn't writeable";

/** How both clients word a command that ran out of their own time. */
const CLIENT_TIMEOUT = 'Command timed out';

/**
 * The store of locks on a Redis connection of `@leyyo/cache` (`@leyyo/cache-redis`,
 * `@leyyo/cache-ioredis`, a single server or a cluster): the key `lock:{<key>}` holds the fence
 * and dies with the lease (`SET NX PX`, the clock of Redis), and `lock:{<key>}:fence` keeps the
 * last fence, `lock:{<key>}:token` the acquire that took it; all in one slot of a cluster. Renew and
 * release are scripts that check the fence.
 */
class CacheLockStore implements LockStore {
  private readonly _ref: CacheRef;
  private readonly _timeoutMs: number;
  private _cache: CacheBase | undefined;
  private _evaluate: Evaluate | undefined;
  /** Frees the lock an acquire took when its answer never came: by its token, its fence is not known. */
  private readonly _takeBacks = new TakeBacks((key, token) =>
    this._run('take-back', TAKE_BACK, this._acquireKeysOf(key, token), [token]),
  );

  constructor(ref: CacheRef, timeoutMs: number) {
    this._ref = ref;
    this._timeoutMs = timeoutMs;
  }

  get name(): string {
    return `cache:${this._cache?.name ?? (typeof this._ref === 'string' ? this._ref : '?')}`;
  }

  /**
   * Resolves the connection, checks that it is Redis and opens it.
   * @throws {DeveloperError} `leyyo.lock.cache.not-found`, `leyyo.lock.cache.wrong-kind`,
   * `leyyo.lock.cache.unsupported-driver`.
   */
  async open(): Promise<void> {
    const connection = this._resolve();
    const evaluate = this._evaluatorOf(connection);
    if (!connection.isConnected) {
      await connection.connect();
    }
    this._cache = connection;
    this._evaluate = evaluate;
  }

  async acquire(key: string, leaseMs: number): Promise<number | undefined> {
    const token = randomUUID();
    const fence = await this._run(
      'acquire',
      ACQUIRE,
      this._acquireKeysOf(key, token),
      [String(leaseMs), String(FENCE_KEEP_MS), token],
      () => {
        this._takeBacks.add(key, token, leaseMs);
      },
    );
    return fence === null || fence === undefined ? undefined : Number(fence);
  }

  async renew(key: string, fence: number, leaseMs: number): Promise<boolean> {
    const done = await this._run('renew', RENEW, this._keysOf(key).slice(0, 1), [
      String(fence),
      String(leaseMs),
    ]);
    return Number(done) === 1;
  }

  async release(key: string, fence: number): Promise<boolean> {
    const done = await this._run('release', RELEASE, this._keysOf(key), [String(fence)]);
    return Number(done) === 1;
  }

  async holder(key: string): Promise<number | undefined> {
    const [lock] = this._keysOf(key);
    const held = await this._run('holder', "return redis.call('GET', KEYS[1])", [lock ?? ''], []);
    return held === null || held === undefined ? undefined : Number(held);
  }

  /**
   * The keys of the lock, its last fence and its token, with the connection's prefix; one slot. A
   * key that begins with `}` would leave the hash tag empty, so it is encoded, under a name of its
   * own that no other key gives.
   */
  private _keysOf(key: string): string[] {
    const connection = this._ready().connection;
    const lock = connection.fullKey(
      key.startsWith('}')
        ? `lock:encoded:{${key.replaceAll('%', '%25').replaceAll('}', '%7D')}}`
        : `lock:{${key}}`,
    );
    return [lock, `${lock}:fence`, `${lock}:token`];
  }

  /** The keys of an acquire: those of the lock and the mark that it was taken back; one slot. */
  private _acquireKeysOf(key: string, token: string): string[] {
    const keys = this._keysOf(key);
    return [...keys, `${keys[0] ?? ''}:taken-back:${token}`];
  }

  /**
   * Runs a script within `commandTimeoutMs`, its failures as the errors of the cache layer: the
   * script goes to the driver's client itself, so nothing else bounds or maps it. `onUnknown`
   * is called when the script may have run although its answer never came.
   * @throws {CacheTimeoutError} when Redis did not answer in time.
   * @throws {CacheUnavailableError} when the script could not be sent or failed.
   */
  private async _run(
    op: string,
    script: string,
    keys: readonly string[],
    args: readonly string[],
    onUnknown?: () => void,
  ): Promise<unknown> {
    const { connection, evaluate } = this._ready();
    const timeoutMs = this._timeoutMs;
    try {
      const pending = evaluate(script, keys, args);
      if (timeoutMs > 0 && (await timeLimits.outlasts(pending, timeoutMs))) {
        void pending.catch(() => undefined);
        onUnknown?.();
        // A command of the cache layer: when it gets no answer either, the driver replaces the
        // connection, which a script sent past the layer never makes it do.
        void connection.ping().catch(() => undefined);
        throw new CacheTimeoutError({ cache: connection.name, op: `lock-${op}`, timeoutMs });
      }
      return await pending;
    } catch (e) {
      if (e instanceof BaseError) {
        throw e;
      }
      if (!this._isNotTaken(e)) {
        onUnknown?.();
      }
      const params = { cache: connection.name, op: `lock-${op}` };
      throw e instanceof Error && e.message.startsWith(CLIENT_TIMEOUT)
        ? CacheTimeoutError.from(e, { ...params, timeoutMs })
        : CacheUnavailableError.from(e, params);
    }
  }

  /** Whether the client's error says that Redis refused the script or never got it. */
  private _isNotTaken(e: unknown): boolean {
    return (
      e instanceof Error &&
      (NOT_TAKEN.has(e.constructor.name) || NOT_TAKEN.has(e.name) || e.message.startsWith(NOT_SENT))
    );
  }

  private _ready(): { readonly connection: CacheBase; readonly evaluate: Evaluate } {
    if (this._cache === undefined || this._evaluate === undefined) {
      throw new DeveloperError(
        'leyyo.lock.cache.not-open',
        'The cache store is used before open()',
        {
          store: this.name,
          hint: 'locks opens its store before the first use; a store used directly must be opened first.',
          fix: "await store.open() before using it, or attach it: LockCache.create().configure({ cache: 'main' }).attach().",
        },
      );
    }
    return { connection: this._cache, evaluate: this._evaluate };
  }

  /**
   * How the driver's client runs a script.
   * @throws {DeveloperError} `leyyo.lock.cache.unsupported-driver` for a driver without scripts.
   */
  private _evaluatorOf(connection: CacheBase): Evaluate {
    switch (connection.tech) {
      case 'redis':
        return (script, keys, args) =>
          (connection.native as NodeRedisClient).eval(script, {
            keys: [...keys],
            arguments: [...args],
          });
      case 'ioredis':
        return (script, keys, args) =>
          (connection.native as IoredisClient).eval(script, keys.length, ...keys, ...args);
      default:
        throw new DeveloperError(
          'leyyo.lock.cache.unsupported-driver',
          `The cache store of locks runs on Redis, not on ${connection.tech}`,
          {
            cache: connection.name,
            tech: connection.tech,
            hint: 'A lock is taken with SET NX PX and renewed and released by its fence in a Lua script, which only Redis runs.',
            fix: 'Give a connection of @leyyo/cache-redis or @leyyo/cache-ioredis; in a test, locks.attachMemory() of @leyyo/lock.',
          },
        );
    }
  }

  /**
   * The connection of the reference.
   * @throws {DeveloperError} `leyyo.lock.cache.not-found`, `leyyo.lock.cache.wrong-kind`.
   */
  private _resolve(): CacheBase {
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = cache.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.lock.cache.not-found',
          `No cache connection is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of cache connections (cache) when the store opens.',
            fix: `Create the connection with the name "${ref}" (e.g. CacheRedis.named('${ref}').configure(...)), or pass the connection itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!isCache(value)) {
      throw new DeveloperError(
        'leyyo.lock.cache.wrong-kind',
        'The store takes a cache connection',
        {
          given: typeof value,
          hint: 'LockCache takes a Redis connection of @leyyo/cache: its name in cache, its token or the object.',
          fix: "LockCache.create().configure({ cache: 'main' }), or the connection .attach() returned.",
        },
      );
    }
    return value;
  }
}

/**
 * The store of locks on a Redis connection of `@leyyo/cache`, given by name, token or object
 * (`prv.6.3`); the application attaches it with
 * `LockCache.create().configure({ cache: 'main' }).attach()`, tests build it here.
 */
export function cacheLockStore(ref: CacheRef, commandTimeoutMs = COMMAND_TIMEOUT_MS): LockStore {
  return new CacheLockStore(ref, commandTimeoutMs);
}
