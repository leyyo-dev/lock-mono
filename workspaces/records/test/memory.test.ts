import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, beforeAll, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { config, SchemaConfig } from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { recordStores, type RecordStore } from '@leyyo/record';
import { MemoryRecordStore } from '@leyyo/record/testing';
import { LockSchemaConfig, locks } from '@leyyo/lock';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';
import {
  LockRecords,
  type RecordsLockStore,
  type RecordsLockStoreOptions,
} from '@leyyo/lock-records';
import { recordsLockStore } from '../src/records-lock-store.ts';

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

/** A connected memory record store of its own, on `clock` when given. */
async function memoryRecordStore(clock?: () => number): Promise<RecordStore> {
  count++;
  const setup = MemoryRecordStore.create(`lock-${String(count)}`);
  const entity = (clock === undefined ? setup : setup.clock(clock)).attach();
  await entity.connect();
  return entity;
}

/** A records store, its schema made and opened, on a new memory record store. */
async function memoryStore(
  options: Omit<RecordsLockStoreOptions, 'store'> = {},
  clock?: () => number,
): Promise<RecordsLockStore> {
  const entity = await memoryRecordStore(clock);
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
  recordStores.$testReset();
});

describe('on the memory record store', () => {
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

  test('[lock-t40] keeps a lease per key in lock.leases of the record store, and the last fence after a release', async () => {
    const clock = fakeClock();
    const store = await memoryStore({ clockRefreshMs: 0 }, clock.now);
    assert.equal(store.name, `records:lock-${String(count)}`);
    assert.equal(store.records.table, 'leyyo_lock_leases');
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
    const entity = await memoryRecordStore();
    const store = recordsLockStore({ store: entity.name });
    locks.attach('main', store);
    assert.deepEqual(await locks.planSchema(), ['collection leyyo_lock_leases']);
    await locks.applySchema();
    await locks.applySchema();
    await store.open();
    assert.equal(await store.acquire('a', 1000), 1);
  });

  test('[lock-t44] opening it without the record store, or on a store without a clock, is a developer error', async () => {
    assert.equal(
      await testTool.rejectionCodeOf(recordsLockStore({ store: 'missing' }).open()),
      'leyyo.record.store.not-found',
    );
    const entity = await memoryRecordStore();
    // A store that gives no clock, as ClickHouse.
    Object.defineProperty(entity, 'recordCapabilities', {
      get: () => ({ claimDue: 'fallback', expire: 'fallback', clock: 'none' }),
    });
    assert.equal(
      await testTool.rejectionCodeOf(recordsLockStore({ store: entity.name }).open()),
      'leyyo.record.store.no-capability',
    );
  });

  test('[lock-t45] locks runs on it: withLock hands each holder a higher fence', async () => {
    const entity = await memoryRecordStore();
    LockRecords.create().configure({ store: entity.name }).attach();
    await locks.applySchema();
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

  test('[lock-t68] LockRecords is configured once before it attaches, under a name of its own and a collection', async () => {
    const entity = await memoryRecordStore();
    assert.throws(
      () => LockRecords.create('audit').attach(),
      testMatch.error({ code: 'leyyo.lock.records.not-configured' }),
    );
    const setup = LockRecords.create('audit').configure({ store: entity.name });
    assert.throws(
      () => setup.configure({ store: entity.name }),
      testMatch.error({ code: 'leyyo.lock.records.configured' }),
    );
    const audit = setup.attach();
    assert.equal(locks.get('audit'), audit);
    assert.equal(audit.storeName, `records:${entity.name}`);
    assert.throws(
      () => LockRecords.create('audit').configure({ store: entity.name }).attach(),
      testMatch.error({ code: 'leyyo.lock.name-taken' }),
    );
    const own = recordsLockStore({ store: entity.name, collection: 'audit_leases' });
    assert.equal(own.records.table, 'leyyo_lock_audit_leases');
  });

  test('[lock-t46] LOCK_SCHEMA_ON_START false keeps open from making the collection in development and test; unset falls back to SCHEMA_ON_START', async () => {
    const entity = MemoryRecordStore.create('lock-strict').strictSchema(true).attach();
    await entity.connect();
    const store = recordsLockStore({ store: 'lock-strict' });
    const missing = 'leyyo.record.missing-collection';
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
