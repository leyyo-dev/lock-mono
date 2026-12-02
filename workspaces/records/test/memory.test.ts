import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, SchemaConfig } from '@leyyo/core';
import { testTool } from '@leyyo/core/testing';
import { entityStores, type EntityStore } from '@leyyo/entity';
import { MemoryEntityStore } from '@leyyo/entity/testing';
import { LockSchemaConfig, locks } from '@leyyo/lock';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';
import {
  recordsLockStore,
  type RecordsLockStore,
  type RecordsLockStoreOptions,
} from '@leyyo/lock-records';

let count = 0;

/** A clock that moves only when told. */
function fakeClock(): { now: () => number; advance: (ms: number) => void } {
  let now = Date.now();
  return {
    now: () => now,
    advance: (ms) => {
      now += ms;
    },
  };
}

/** A connected memory entity store of its own, on `clock` when given. */
async function memoryEntityStore(clock?: () => number): Promise<EntityStore> {
  count++;
  const setup = MemoryEntityStore.create(`lock-${String(count)}`);
  const entity = (clock === undefined ? setup : setup.clock(clock)).attach();
  await entity.connect();
  return entity;
}

/** A records store, its schema made and opened, on a new memory entity store. */
async function memoryStore(
  options: RecordsLockStoreOptions = {},
  clock?: () => number,
): Promise<RecordsLockStore> {
  const entity = await memoryEntityStore(clock);
  const store = recordsLockStore({ store: entity.name, ...options });
  await store.applySchema();
  await store.open();
  return store;
}

beforeAll(() => {
  // The table prefix is read from the config; outside a lifecycle the tests load it.
  if (!config.isLoaded) {
    config.load({ sources: [testTool.source({})] });
  }
});

beforeEach(() => {
  entityStores.$testReset();
});

describe('on the memory entity store', () => {
  // On the store's clock, faked, so leases end without waiting.
  lockStoreSuite('records on memory', async () => {
    const clock = fakeClock();
    return {
      store: await memoryStore({ clockRefreshMs: 0 }, clock.now),
      advance: clock.advance,
    };
  });

  // On the process clock through the kept offset (the default of the record layer), waiting.
  lockStoreSuite('records on memory, real clock', async () => ({ store: await memoryStore() }), {
    leaseMs: 150,
  });
});

describe('the records lock store', () => {
  afterEach(() => {
    locks.$testReset();
  });

  test('[lock-t40] keeps a lease per key in lock.leases of the entity store, and the last fence after a release', async () => {
    const clock = fakeClock();
    const store = await memoryStore({ clockRefreshMs: 0 }, clock.now);
    assert.equal(store.name, `records:lock-${String(count)}`);
    assert.equal(store.records.table, 'leyyo_lock_leases');
    assert.equal(recordsLockStore().name, 'records:main');
    assert.equal(await store.acquire('invoice:42', 1000), 1);
    const held = await store.records.collection.get('invoice:42');
    assert.deepEqual(held?.value, { fence: 1, heldUntil: clock.now() + 1000 });
    assert.equal(await store.release('invoice:42', 1), true);
    const released = await store.records.collection.get('invoice:42');
    assert.deepEqual(released?.value, { fence: 1, heldUntil: 0 });
  });

  test("[lock-t41] a lease is measured by the store's clock, never by the process's", async () => {
    const clock = fakeClock();
    const store = await memoryStore({ clockRefreshMs: 0 }, clock.now);
    const fence = await store.acquire('a', 20);
    assert.equal(fence, 1);
    // The process clock passes the lease; the store's has not moved.
    await sleep(60);
    assert.equal(await store.acquire('a', 20), undefined);
    assert.equal(await store.holder('a'), 1);
    assert.equal(await store.renew('a', 1, 20), true);
    clock.advance(25);
    assert.equal(await store.holder('a'), undefined);
    assert.equal(await store.renew('a', 1, 20), false);
    assert.equal(await store.acquire('a', 20), 2);
  });

  test('[lock-t42] a release answers true again for its own fence, and frees an ended lease nobody took', async () => {
    const clock = fakeClock();
    const store = await memoryStore({ clockRefreshMs: 0 }, clock.now);
    assert.equal(await store.acquire('a', 1000), 1);
    assert.equal(await store.release('a', 1), true);
    assert.equal(await store.release('a', 1), true);
    assert.equal(await store.acquire('b', 1000), 1);
    clock.advance(2000);
    assert.equal(await store.release('b', 1), true);
    assert.deepEqual((await store.records.collection.get('b'))?.value, { fence: 1, heldUntil: 0 });
    assert.equal(await store.acquire('b', 1000), 2);
  });

  test('[lock-t43] the schema step lock plans and makes the collection, again without harm', async () => {
    const entity = await memoryEntityStore();
    const store = recordsLockStore({ store: entity.name });
    locks.use(store);
    assert.deepEqual(await locks.planSchema(), ['collection leyyo_lock_leases']);
    await locks.applySchema();
    await locks.applySchema();
    await store.open();
    assert.equal(await store.acquire('a', 1000), 1);
  });

  test('[lock-t44] opening it without the entity store, or on a store without a clock, is a developer error', async () => {
    assert.equal(
      await testTool.rejectionCodeOf(recordsLockStore({ store: 'missing' }).open()),
      'leyyo.entity.store.not-found',
    );
    const entity = await memoryEntityStore();
    // A store that gives no clock, as ClickHouse.
    Object.defineProperty(entity, 'recordCapabilities', {
      get: () => ({ claimDue: 'fallback', expire: 'fallback', clock: 'none' }),
    });
    assert.equal(
      await testTool.rejectionCodeOf(recordsLockStore({ store: entity.name }).open()),
      'leyyo.entity.store.no-capability',
    );
  });

  test('[lock-t45] locks runs on it: withLock hands each holder a higher fence', async () => {
    const entity = await memoryEntityStore();
    const store = recordsLockStore({ store: entity.name });
    await store.applySchema();
    locks.use(store);
    await locks.start();
    const first = await locks.withLock('relay:outbox', (lease) => Promise.resolve(lease.fence), {
      leaseMs: 1000,
    });
    const second = await locks.withLock('relay:outbox', (lease) => Promise.resolve(lease.fence), {
      leaseMs: 1000,
    });
    assert.equal(first, 1);
    assert.equal(second, 2);
    locks.stop();
  });

  test('[lock-t46] LOCK_SCHEMA_ON_START false keeps open from making the collection in development and test; unset falls back to SCHEMA_ON_START', async () => {
    const entity = MemoryEntityStore.create('lock-strict').strictSchema(true).attach();
    await entity.connect();
    const store = recordsLockStore({ store: 'lock-strict' });
    const missing = 'leyyo.entity.records.missing-collection';
    try {
      // A test run makes the schema at start by default; the package's own false wins.
      config.$testSet(SchemaConfig, {});
      config.$testSet(LockSchemaConfig, { onStart: false });
      assert.equal(await testTool.rejectionCodeOf(store.open()), missing);
      assert.equal((await store.records.collection.inspect())?.hasCollection, false);
      // Unset: SCHEMA_ON_START decides, off first, then the default of a test run.
      config.$testSet(LockSchemaConfig, {});
      config.$testSet(SchemaConfig, { onStart: false });
      assert.equal(await testTool.rejectionCodeOf(store.open()), missing);
      config.$testSet(SchemaConfig, {});
      await store.open();
      assert.equal((await store.records.collection.inspect())?.hasCollection, true);
    } finally {
      config.$testSet(SchemaConfig, {});
      config.$testSet(LockSchemaConfig, {});
    }
  });
});
