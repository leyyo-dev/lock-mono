import { connect, createServer, type Socket } from 'node:net';
import { afterAll, afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import { DeveloperError, logger } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { cache, type CacheBase, CacheTimeoutError, CacheUnavailableError } from '@leyyo/cache';
import { CacheMemory } from '@leyyo/cache/testing';
import { CacheIoredis } from '@leyyo/cache-ioredis';
import { CacheRedis } from '@leyyo/cache-redis';
import { locks } from '@leyyo/lock';
import { LockCache } from '@leyyo/lock-cache';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';
import { vitestKit } from '@leyyo/test/vitest';
import { cacheLockStore } from '../src/cache-store.ts';
import { TakeBacks } from '../src/take-backs.ts';

/** A driver of the leyyo catalog: its env prefix and how it is attached. */
interface DriverCase {
  readonly name: string;
  readonly prefix: string;
  readonly attach: (name: string, url: string, prefix: string) => CacheBase;
}

// Each driver runs when its `{PREFIX}_URL` is set (ly-redis of the leyyo catalog); every test
// gets a key prefix of its own, removed at the end.
const redisCase: DriverCase = {
  name: 'redis',
  prefix: 'CACHE_REDIS',
  attach: (n, url, prefix) => CacheRedis.create(n).configure({ url, prefix }).attach(),
};
const ioredisCase: DriverCase = {
  name: 'ioredis',
  prefix: 'CACHE_IOREDIS',
  attach: (n, url, prefix) => CacheIoredis.create(n).configure({ url, prefix }).attach(),
};
const DRIVERS: readonly DriverCase[] = [redisCase, ioredisCase];

let count = 0;
const opened: CacheBase[] = [];

afterAll(async () => {
  for (const connection of opened) {
    await connection.deleteByPrefix('lock:');
    await connection.close();
  }
  cache.$testReset();
});

/** A proxy before Redis whose answers can be held back: a connection that went silent. */
async function silentProxy(
  target: string,
): Promise<{ url: string; silence: () => void; resume: () => void; close: () => void }> {
  const url = new URL(target);
  const port = Number(url.port);
  const { hostname } = url;
  let isSilent = false;
  const pairs: { client: Socket; server: Socket }[] = [];
  const held: (() => void)[] = [];
  const proxy = createServer((client) => {
    const server = connect(port, hostname);
    pairs.push({ client, server });
    client.on('data', (d) => server.write(d));
    server.on('data', (d) => {
      const pass = (): void => {
        client.write(d);
      };
      if (isSilent) {
        held.push(pass);
      } else {
        pass();
      }
    });
    for (const [one, other] of [
      [client, server],
      [server, client],
    ] as const) {
      one.on('error', () => undefined);
      one.on('close', () => other.destroy());
    }
  });
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve));
  const address = proxy.address();
  url.hostname = '127.0.0.1';
  url.port = String(typeof address === 'object' ? address?.port : 0);
  return {
    url: url.href,
    silence: () => {
      isSilent = true;
    },
    resume: () => {
      isSilent = false;
      for (const pass of held.splice(0)) {
        pass();
      }
    },
    close: () => {
      for (const pair of pairs) {
        pair.client.destroy();
      }
      proxy.close();
    },
  };
}

for (const driver of DRIVERS) {
  const url = testTool.envOf(driver.prefix)['url'];
  describe.skipIf(url === undefined)(`cache locks on ${driver.name}`, () => {
    vitestKit.useRealRun({
      package: '@leyyo/lock-cache',
      target: 'Redis 8 (redis:8)',
      kind: 'container',
    });
    lockStoreSuite(driver.name, async () => {
      count++;
      const name = `lock-${driver.name}-${String(count)}`;
      const connection = driver.attach(name, url ?? '', `${name}-${Date.now().toString(36)}`);
      opened.push(connection);
      const store = cacheLockStore(connection);
      await store.open();
      return { store };
    });
  });
}

/**
 * An acquire on a connection of `driver` that went silent: how it ended, whether Redis took the
 * lock meanwhile, and whether it was freed once the answers came.
 */
async function acquireSilent(
  driver: DriverCase,
  commandTimeoutMs?: number,
): Promise<{ outcome: unknown; wasTaken: boolean; isFreed: boolean }> {
  const { url } = testTool.envOf(driver.prefix);
  const proxy = await silentProxy(url ?? '');
  const name = `lock-silent-${driver.name}-${String(commandTimeoutMs)}`;
  const prefix = `${name}-${Date.now().toString(36)}`;
  const connection = driver.attach(name, proxy.url, prefix);
  onTestFinished(async () => {
    await connection.close(1000).catch(() => undefined);
    proxy.close();
  });
  const store = cacheLockStore(connection, commandTimeoutMs);
  await store.open();
  const direct = driver.attach(`${name}-direct`, url ?? '', prefix);
  opened.push(direct);
  const other = cacheLockStore(direct);
  await other.open();
  proxy.silence();
  const acquiring = store.acquire('a', 60_000).catch((e: unknown) => e);
  // Looked at while the acquire waits: once it gave up, Redis may have freed the lock already.
  const wasTaken = await testTool
    .until(async () => (await other.holder('a')) !== undefined, { timeoutMs: 150 })
    .then(
      () => true,
      () => false,
    );
  const outcome = await Promise.race([
    acquiring,
    new Promise((resolve) => {
      setTimeout(resolve, (commandTimeoutMs ?? 2000) + 1500, 'hangs');
    }),
  ]);
  proxy.resume();
  const isFreed = await testTool
    .until(async () => (await other.holder('a')) === undefined, { timeoutMs: 5000 })
    .then(
      () => true,
      () => false,
    );
  return { outcome, wasTaken, isFreed };
}

describe.skipIf(testTool.envOf('CACHE_REDIS')['url'] === undefined)('a silent redis', () => {
  test('[lock-t89] an acquire sent twice by its client holds the lock once, with one fence; its token takes back only its own lock', async () => {
    const { url } = testTool.envOf('CACHE_REDIS');
    const connection = redisCase.attach(
      'lock-twice',
      url ?? '',
      `twice-${Date.now().toString(36)}`,
    );
    opened.push(connection);
    await connection.connect();
    const native = connection.native as {
      eval: (script: string, options: { keys: string[]; arguments: string[] }) => Promise<unknown>;
    };
    const run = native.eval.bind(native);
    let isLost = false;
    const sent: { script: string; options: Parameters<typeof run>[1] }[] = [];
    native.eval = async (script, options) => {
      sent.push({ script, options });
      // As ioredis does with a command whose connection broke before its answer.
      await run(script, options);
      const answer = await run(script, options);
      if (isLost) {
        isLost = false;
        throw clientError('SocketClosedUnexpectedlyError', 'Socket closed unexpectedly');
      }
      return answer;
    };
    const store = cacheLockStore(connection);
    await store.open();
    const fence = await store.acquire('a', 60_000);
    assert.equal(await store.holder('a'), fence);
    // Another acquire that got no answer never frees the lock of the first.
    isLost = true;
    await testTool.rejectionOf(store.acquire('a', 60_000));
    await testTool.settle(100);
    assert.equal(sent.length, 4);
    assert.equal(await store.holder('a'), fence);
    assert.equal(await store.release('a', fence ?? 0), true);
    isLost = true;
    await testTool.rejectionOf(store.acquire('a', 60_000));
    await testTool.until(async () => (await store.holder('a')) === undefined);
    assert.ok(Number(await store.acquire('a', 60_000)) > Number(fence));
  });

  test('[lock-t102] an acquire that its client sends only after it was taken back takes no lock', async () => {
    const { url } = testTool.envOf('CACHE_REDIS');
    const connection = redisCase.attach('lock-late', url ?? '', `late-${Date.now().toString(36)}`);
    opened.push(connection);
    await connection.connect();
    const native = connection.native as {
      eval: (script: string, options: { keys: string[]; arguments: string[] }) => Promise<unknown>;
    };
    const run = native.eval.bind(native);
    const kept: (() => Promise<unknown>)[] = [];
    // As the cluster of ioredis does after a failover: another node gets the acquire later.
    native.eval = (script, options) => {
      if (!script.includes("'NX'") || kept.length > 0) {
        return run(script, options);
      }
      kept.push(() => run(script, options));
      return Promise.reject(clientError('Error', 'Command timed out'));
    };
    const store = cacheLockStore(connection);
    await store.open();
    await testTool.rejectionOf(store.acquire('a', 60_000));
    await testTool.settle(100);
    assert.equal(await kept[0]?.(), null);
    assert.equal(await store.holder('a'), undefined);
    assert.ok(Number(await store.acquire('a', 60_000)) > 0);
  });

  test('[lock-t104] a full Redis still frees a lock taken back, and the mark is tried until it is written', async () => {
    const { url } = testTool.envOf('CACHE_REDIS');
    const connection = redisCase.attach('lock-full', url ?? '', `full-${Date.now().toString(36)}`);
    opened.push(connection);
    await connection.connect();
    const native = connection.native as {
      eval: (script: string, options: { keys: string[]; arguments: string[] }) => Promise<unknown>;
    };
    const run = native.eval.bind(native);
    // As Redis at maxmemory with noeviction: a script may write only after it freed something.
    const full = `
local real, freed = redis, false
local redis = { call = function(name, ...)
  if name == 'SET' and not freed then error('OOM command not allowed') end
  if name == 'DEL' then freed = true end
  return real.call(name, ...)
end }
`;
    let isFull = true;
    let isRun = true;
    const kept: (() => Promise<unknown>)[] = [];
    native.eval = async (script, options) => {
      if (!script.includes("'NX'")) {
        return run(isFull ? full + script : script, options);
      }
      kept.push(() => run(script, options));
      if (isRun) {
        await run(script, options);
      }
      throw clientError('SocketClosedUnexpectedlyError', 'Socket closed unexpectedly');
    };
    const store = cacheLockStore(connection);
    await store.open();
    await testTool.rejectionOf(store.acquire('a', 60_000));
    await testTool.until(async () => (await store.holder('a')) === undefined);
    assert.equal(await kept[0]?.(), null);
    // Nothing to free: the mark waits until Redis has room again.
    isRun = false;
    await testTool.rejectionOf(store.acquire('b', 60_000));
    await testTool.settle(100);
    isFull = false;
    await testTool.settle(1_000);
    assert.equal(await kept[1]?.(), null);
    assert.equal(await store.holder('b'), undefined);
  });

  test('[lock-t81] a script Redis never answers ends in CacheTimeoutError, and a late lock is freed', async () => {
    const { outcome, wasTaken, isFreed } = await acquireSilent(redisCase, 200);
    assert.ok(outcome instanceof CacheTimeoutError, String(outcome));
    assert.deepEqual({ wasTaken, isFreed }, { wasTaken: true, isFreed: true });
  });

  test('[lock-t86] the same with the default time limits', { timeout: 15_000 }, async () => {
    const { outcome, wasTaken, isFreed } = await acquireSilent(redisCase);
    assert.ok(outcome instanceof CacheTimeoutError, String(outcome));
    assert.deepEqual({ wasTaken, isFreed }, { wasTaken: true, isFreed: true });
  });
});

describe.skipIf(testTool.envOf('CACHE_IOREDIS')['url'] === undefined)('a silent ioredis', () => {
  test('[lock-t82] ioredis: a script Redis never answers ends in CacheTimeoutError, and a late lock is freed', async () => {
    const { outcome, wasTaken, isFreed } = await acquireSilent(ioredisCase, 200);
    assert.ok(outcome instanceof CacheTimeoutError, String(outcome));
    assert.deepEqual({ wasTaken, isFreed }, { wasTaken: true, isFreed: true });
  });

  test(
    '[lock-t87] ioredis: the same with the default time limits, where its own command timeout ends first',
    { timeout: 15_000 },
    async () => {
      const { outcome, wasTaken, isFreed } = await acquireSilent(ioredisCase);
      assert.ok(outcome instanceof CacheTimeoutError, String(outcome));
      assert.deepEqual({ wasTaken, isFreed }, { wasTaken: true, isFreed: true });
    },
  );
});

/** A connection whose client answers `answer`, seen as a node-redis one. */
function fakeRedis(answer: (...args: unknown[]) => Promise<unknown>): CacheBase {
  count++;
  const connection = CacheMemory.create(`lock-fake-${String(count)}`)
    .configure({ prefix: 'locks' })
    .attach();
  Object.defineProperties(connection, {
    tech: { value: 'redis' },
    native: { value: { eval: answer }, configurable: true },
  });
  return connection;
}

/** An error of a client, by the name of its class. */
function clientError(name: string, message: string): Error {
  const error = new TypeError(message);
  Object.defineProperty(error, 'constructor', { value: { name } });
  error.name = name === 'ReplyError' ? name : 'Error';
  return error;
}

describe('answers of the client', () => {
  test('[lock-t105] the keys of a lock share a hash tag that is never empty; only a key that begins with } is encoded', async () => {
    const seen: string[][] = [];
    const connection = fakeRedis((_script, options) => {
      seen.push((options as { keys: string[] }).keys);
      return Promise.resolve('1');
    });
    const store = cacheLockStore(connection);
    await store.open();
    const keys = ['orders:1', 'a}b', '{a', '%7Dabc', '}', '}abc', '}%7Dabc', '}}abc'];
    for (const key of keys) {
      await store.acquire(key, 1_000);
    }
    const locks = seen.map(([lock]) => lock ?? '');
    testMatch.same(locks.slice(0, 5), [
      'locks:lock:{orders:1}',
      'locks:lock:{a}b}',
      'locks:lock:{{a}',
      'locks:lock:{%7Dabc}',
      'locks:lock:encoded:{%7D}',
    ]);
    assert.equal(new Set(locks).size, keys.length);
    // The part Redis Cluster hashes: from the first { to the next }.
    for (const all of seen) {
      const tags = new Set(all.map((k) => /^[^{]*\{([^}]+)\}/.exec(k)?.[1]));
      assert.equal(tags.size, 1);
      assert.ok(!tags.has(undefined), all[0]);
    }
  });

  test('[lock-t88] an acquire that got no answer is taken back by its own token, until that got through; one that was answered or never sent is not', async () => {
    const cases: [string, string, boolean][] = [
      // node-redis, then ioredis.
      ['SocketClosedUnexpectedlyError', 'Socket closed unexpectedly', true],
      ['DisconnectsClientError', 'Disconnects client', true],
      ['Error', 'Command timed out', true],
      ['Error', 'Connection is closed.', true],
      ['MaxRetriesPerRequestError', 'Reached the max retries per request limit', true],
      ['SimpleError', 'OOM command not allowed', false],
      ['ClientOfflineError', 'The client is offline', false],
      ['ClientClosedError', 'The client is closed', false],
      ['TimeoutError', 'Command timed out after 2000ms waiting to be sent', false],
      ['ReplyError', 'LOADING Redis is loading the dataset in memory', false],
      ['Error', "Stream isn't writeable and enableOfflineQueue options is false", false],
    ];
    for (const [name, message, isTakenBack] of cases) {
      const calls: { keys: string[]; arguments: string[] }[] = [];
      const connection = fakeRedis((_script, options) => {
        calls.push(options as (typeof calls)[number]);
        // The first try to take it back fails too: the connection is not there yet.
        return calls.length < 3 ? Promise.reject(clientError(name, message)) : Promise.resolve(1);
      });
      const store = cacheLockStore(connection);
      await store.open();
      const e = await testTool.rejectionOf(store.acquire('a', 60_000));
      const isTimeout = message.startsWith('Command timed out');
      assert.equal(e instanceof CacheTimeoutError, isTimeout, message);
      assert.equal(e instanceof CacheUnavailableError, !isTimeout, message);
      await testTool.settle(400);
      assert.equal(calls.length, isTakenBack ? 3 : 1, message);
      const [acquire, ...undone] = calls;
      const token = acquire?.arguments.at(-1);
      assert.match(String(token), /^[0-9a-f-]{36}$/);
      for (const undo of undone) {
        assert.deepEqual(undo.arguments, [token], message);
        assert.deepEqual(undo.keys, acquire?.keys);
      }
      await connection.close();
    }
  });

  /** A client of ioredis in an outage: what it had sent is kept and runs when Redis is back. */
  function outage(): {
    connection: CacheBase;
    locks: Set<unknown>;
    tries: () => number;
    end: () => void;
  } {
    const locks = new Set<unknown>();
    const kept: unknown[] = [];
    let isDown = true;
    let tries = 0;
    const connection = fakeRedis((script, options) => {
      const token = (options as { arguments: string[] }).arguments.at(-1);
      if (String(script).includes("'NX'")) {
        kept.push(token);
        return Promise.reject(clientError('Error', 'Command timed out'));
      }
      tries++;
      return isDown
        ? Promise.reject(clientError('Error', "Stream isn't writeable"))
        : Promise.resolve(locks.delete(token) ? 1 : 0);
    });
    return {
      connection,
      locks,
      tries: () => tries,
      end: () => {
        isDown = false;
        for (const token of kept) {
          locks.add(token);
        }
      },
    };
  }

  /** The warnings of the store from now on, until the test ends. */
  function warnings(): () => string[] {
    const lines = logger.$testCapture();
    onTestFinished(() => {
      logger.$testReset();
    });
    return () => lines.filter((r) => r.level === 'warn').map((r) => r.message);
  }

  test('[lock-t90] an outage longer than the lease: the acquire that runs after it is taken back, with one warning', async () => {
    const { connection, locks: held, end } = outage();
    const warned = warnings();
    const store = cacheLockStore(connection);
    await store.open();
    await testTool.rejectionOf(store.acquire('a', 200));
    await testTool.settle(1_000);
    end();
    assert.equal(held.size, 1);
    await testTool.until(() => held.size === 0, { timeoutMs: 3_000 });
    assert.equal(warned().length, 1);
    assert.doesNotMatch(String(warned()[0]), /lease ends/);
    await connection.close();
  });

  test('[lock-t91] many acquires without an answer cost a few tries per wait, and all are taken back', async () => {
    const { connection, locks: held, tries, end } = outage();
    const warned = warnings();
    const store = cacheLockStore(connection);
    await store.open();
    await Promise.all(
      Array.from({ length: 400 }, (_, i) =>
        testTool.rejectionOf(store.acquire(`k${String(i)}`, 60_000)),
      ),
    );
    await testTool.settle(1_000);
    // 64 at once, then 16 after 250 ms and 16 after 500 ms more.
    assert.ok(tries() <= 96, String(tries()));
    end();
    assert.equal(held.size, 400);
    await testTool.until(() => held.size === 0, { timeoutMs: 3_000 });
    assert.equal(warned().length, 1);
    await connection.close();
  });

  test('[lock-t92] the tries end when the connection is closed', async () => {
    const { connection, tries } = outage();
    warnings();
    const store = cacheLockStore(connection);
    await store.open();
    await testTool.rejectionOf(store.acquire('a', 60_000));
    Object.defineProperty(connection, 'native', {
      get: () => {
        throw new DeveloperError('leyyo.cache.not-connected', 'closed');
      },
    });
    const before = tries();
    const pings = vi.spyOn(connection, 'fullKey');
    await testTool.settle(1_200);
    assert.equal(tries(), before);
    // One look at the closed connection, then nothing.
    assert.equal(pings.mock.calls.length, 1);
    await connection.close();
  });

  test('[lock-t97] a new entry is tried at once while others wait', async () => {
    const freed: string[] = [];
    const takeBacks = new TakeBacks((key) => {
      if (key === 'dead') {
        return Promise.reject(new TypeError('dead shard'));
      }
      freed.push(key);
      return Promise.resolve();
    });
    warnings();
    for (let i = 0; i < 40; i++) {
      takeBacks.add('dead', `d${String(i)}`, 60_000);
    }
    await testTool.settle(10);
    takeBacks.add('ok', 'ok', 60_000);
    await testTool.settle(10);
    assert.deepEqual(freed, ['ok']);
  });

  test('[lock-t98] an error reply of Redis is tried until the lease is over, not until the connection is closed', async () => {
    const connection = fakeRedis((script) =>
      Promise.reject(
        String(script).includes("'NX'")
          ? clientError('SocketClosedUnexpectedlyError', 'Socket closed unexpectedly')
          : clientError('ErrorReply', 'NOPERM this user has no permissions'),
      ),
    );
    const warned = warnings();
    const store = cacheLockStore(connection);
    await store.open();
    const looks = vi.spyOn(connection, 'fullKey');
    await testTool.rejectionOf(store.acquire('a', 600));
    await testTool.settle(1_000);
    const tries = looks.mock.calls.length;
    await testTool.settle(1_500);
    assert.equal(looks.mock.calls.length, tries);
    assert.match(String(warned().at(-1)), /their leases end them/);
    await connection.close();
  });

  test('[lock-t99] above the cap the oldest are left to their leases, with one line in the log', async () => {
    const warned = warnings();
    const takeBacks = new TakeBacks(() => Promise.reject(new TypeError('gone')));
    for (let i = 0; i < 10_020; i++) {
      takeBacks.add('k', `t${String(i)}`, 60_000);
    }
    await testTool.settle(100);
    assert.equal(warned().filter((m) => m.includes('too many')).length, 1);
  });

  test('[lock-t100] entries given up at the end of their leases share one line, with their count and a key', async () => {
    const lines = logger.$testCapture();
    onTestFinished(() => {
      logger.$testReset();
    });
    const takeBacks = new TakeBacks(() =>
      Promise.reject(
        CacheUnavailableError.from(clientError('ErrorReply', 'NOPERM'), { cache: 'x', op: 'y' }),
      ),
    );
    for (let i = 0; i < 50; i++) {
      takeBacks.add(`k${String(i)}`, `t${String(i)}`, 200);
    }
    await testTool.settle(1_500);
    const ended = lines.filter((r) => r.message.includes('lease')).map((r) => r.fields ?? {});
    testMatch.same(
      ended.map((f) => f['count']),
      [50],
    );
    assert.match(String(ended.map((f) => f['key'])), /^k\d+$/);
  });

  test('[lock-t101] at most 64 first tries run at once, the rest goes to the loop', async () => {
    warnings();
    let running = 0;
    let peak = 0;
    let freed = 0;
    const takeBacks = new TakeBacks(async () => {
      running++;
      peak = Math.max(peak, running);
      await testTool.settle(5);
      running--;
      freed++;
    });
    for (let i = 0; i < 500; i++) {
      takeBacks.add('k', `t${String(i)}`, 60_000);
    }
    await testTool.until(() => freed === 500);
    assert.ok(peak <= 64, String(peak));
  });

  test('[lock-t103] a try without an answer puts the end of the lease off', async () => {
    warnings();
    let calls = 0;
    const takeBacks = new TakeBacks(() => {
      calls++;
      // After 0, 250, 750 and 1750 ms; only the second one gets no answer.
      return Promise.reject(
        calls === 2
          ? new TypeError('away')
          : CacheUnavailableError.from(clientError('ErrorReply', 'LOADING'), {
              cache: 'x',
              op: 'y',
            }),
      );
    });
    takeBacks.add('k', 't', 400);
    await testTool.settle(2_200);
    assert.equal(calls, 4);
  });

  test('[lock-t83] a failure of the client is a CacheUnavailableError with its cause', async () => {
    const cause = new TypeError('socket closed');
    const connection = fakeRedis(() => Promise.reject(cause));
    const store = cacheLockStore(connection);
    await store.open();
    for (const call of [
      () => store.acquire('a', 1000),
      () => store.renew('a', 1, 1000),
      () => store.release('a', 1),
      () => store.holder('a'),
    ]) {
      const e = await testTool.rejectionOf(call());
      assert.ok(e instanceof CacheUnavailableError);
      assert.equal(e.$causes[0]?.message, cause.message);
    }
    await connection.close();
  });
});

describe('opening', () => {
  afterEach(async () => {
    for (const connection of cache.list()) {
      if (!opened.includes(connection)) {
        await connection.close();
      }
    }
  });

  test('[lock-t35] a cache without scripts (memory, Memcached) is a developer error', async () => {
    const memory = CacheMemory.create('lock-memory').configure({ prefix: 'locks' }).attach();
    await assert.rejects(
      cacheLockStore(memory).open(),
      testMatch.error({ code: 'leyyo.lock.cache.unsupported-driver' }),
    );
  });

  test('[lock-t36] an unknown connection name is a developer error', async () => {
    await assert.rejects(
      cacheLockStore('nope').open(),
      testMatch.error({ code: 'leyyo.lock.cache.not-found' }),
    );
  });
});

describe('LockCache', () => {
  afterEach(() => {
    locks.$testReset();
  });

  test('[lock-t69] is configured once before it attaches, and attaches under its name', () => {
    assert.throws(
      () => LockCache.create().attach(),
      testMatch.error({ code: 'leyyo.lock.cache.not-configured' }),
    );
    const setup = LockCache.create('jobs').configure({ cache: 'main' });
    assert.throws(
      () => setup.configure({ cache: 'main' }),
      testMatch.error({ code: 'leyyo.lock.cache.configured' }),
    );
    const jobs = setup.attach();
    assert.equal(locks.get('jobs'), jobs);
    assert.equal(jobs.storeName, 'cache:main');
  });
});
