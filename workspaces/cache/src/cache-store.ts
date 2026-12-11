import { container, DeveloperError, Token } from '@leyyo/core';
import { cache, CacheBase } from '@leyyo/cache';
import type { LockStore } from '@leyyo/lock';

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
 * Takes KEYS[1] for ARGV[1] ms with `SET NX PX` unless it is held, with a fence above the last one
 * (KEYS[2]) and above the time of the server in microseconds, so a fence still rises after a
 * restart lost both keys. The fence or nil. Lua numbers are doubles; a time in microseconds is
 * exact in them, and `%.0f` writes it without an exponent.
 */
const ACQUIRE = `
if redis.call('EXISTS', KEYS[1]) == 1 then return false end
local t = redis.call('TIME')
local fence = tonumber(t[1]) * 1000000 + tonumber(t[2])
local last = tonumber(redis.call('GET', KEYS[2]) or '0')
if last >= fence then fence = last + 1 end
local text = string.format('%.0f', fence)
if not redis.call('SET', KEYS[1], text, 'NX', 'PX', ARGV[1]) then return false end
redis.call('SET', KEYS[2], text, 'PX', ARGV[2])
return text`;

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
  redis.call('DEL', KEYS[1])
  return 1
end
if not held and redis.call('GET', KEYS[2]) == ARGV[1] then return 1 end
return 0`;

/**
 * How long the last fence of a key is kept after its acquire, in milliseconds: a day. A fence
 * also counts the time of the server, so a fence forgotten after it never lets one go back.
 */
const FENCE_KEEP_MS = 86_400_000;

/**
 * The store of locks on a Redis connection of `@leyyo/cache` (`@leyyo/cache-redis`,
 * `@leyyo/cache-ioredis`, a single server or a cluster): the key `lock:{<key>}` holds the fence
 * and dies with the lease (`SET NX PX`, the clock of Redis), and `lock:{<key>}:fence` keeps the
 * last fence; both in one slot of a cluster. Renew and release are scripts that check the fence.
 */
class CacheLockStore implements LockStore {
  private readonly _ref: CacheRef;
  private _cache: CacheBase | undefined;
  private _evaluate: Evaluate | undefined;

  constructor(ref: CacheRef) {
    this._ref = ref;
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
    const fence = await this._run(ACQUIRE, this._keysOf(key), [
      String(leaseMs),
      String(FENCE_KEEP_MS),
    ]);
    return fence === null || fence === undefined ? undefined : Number(fence);
  }

  async renew(key: string, fence: number, leaseMs: number): Promise<boolean> {
    const done = await this._run(RENEW, this._keysOf(key).slice(0, 1), [
      String(fence),
      String(leaseMs),
    ]);
    return Number(done) === 1;
  }

  async release(key: string, fence: number): Promise<boolean> {
    const done = await this._run(RELEASE, this._keysOf(key), [String(fence)]);
    return Number(done) === 1;
  }

  async holder(key: string): Promise<number | undefined> {
    const [lock] = this._keysOf(key);
    const held = await this._run("return redis.call('GET', KEYS[1])", [lock ?? ''], []);
    return held === null || held === undefined ? undefined : Number(held);
  }

  /** The key of the lock and of its last fence, with the prefix of the connection; one slot. */
  private _keysOf(key: string): string[] {
    const connection = this._ready().connection;
    const lock = connection.fullKey(`lock:{${key}}`);
    return [lock, `${lock}:fence`];
  }

  private _run(script: string, keys: readonly string[], args: readonly string[]): Promise<unknown> {
    return this._ready().evaluate(script, keys, args);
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
export function cacheLockStore(ref: CacheRef): LockStore {
  return new CacheLockStore(ref);
}
