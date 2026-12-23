import { afterAll, afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { cache, type CacheBase } from '@leyyo/cache';
import { CacheMemory } from '@leyyo/cache/testing';
import { CacheIoredis } from '@leyyo/cache-ioredis';
import { CacheRedis } from '@leyyo/cache-redis';
import { locks } from '@leyyo/lock';
import { LockCache } from '@leyyo/lock-cache';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';
import { vitestKit } from '@leyyo/test/vitest';
import { cacheLockStore } from '../src/cache-store.ts';

/** A driver of the leyyo catalog: its env prefix and how it is attached. */
interface DriverCase {
  readonly name: string;
  readonly prefix: string;
  readonly attach: (name: string, url: string, prefix: string) => CacheBase;
}

// Each driver runs when its `{PREFIX}_URL` is set (ly-redis of the leyyo catalog); every test
// gets a key prefix of its own, removed at the end.
const DRIVERS: readonly DriverCase[] = [
  {
    name: 'redis',
    prefix: 'CACHE_REDIS',
    attach: (n, url, prefix) => CacheRedis.create(n).configure({ url, prefix }).attach(),
  },
  {
    name: 'ioredis',
    prefix: 'CACHE_IOREDIS',
    attach: (n, url, prefix) => CacheIoredis.create(n).configure({ url, prefix }).attach(),
  },
];

let count = 0;
const opened: CacheBase[] = [];

afterAll(async () => {
  for (const connection of opened) {
    await connection.deleteByPrefix('lock:');
    await connection.close();
  }
  cache.$testReset();
});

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
