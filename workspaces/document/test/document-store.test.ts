import { afterAll, afterEach, beforeAll, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { testMatch, testTool } from '@leyyo/core/testing';
import { documents } from '@leyyo/document';
import { DocumentCouchbase } from '@leyyo/document-couchbase';
import { DocumentMongodb } from '@leyyo/document-mongodb';
import { DocumentMemory } from '@leyyo/document/testing';
import { fakeLockClock } from '@leyyo/lock-testing';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';
import { documentLockStore } from '@leyyo/lock-document';

let count = 0;
const memory = async (name?: string): Promise<DocumentMemory> => {
  count++;
  const store = DocumentMemory.create(name ?? `lock-${String(count)}`)
    .configure({})
    .attach();
  await store.connect();
  return store;
};

describe('memory', () => {
  afterEach(async () => {
    for (const store of documents.list()) {
      await store.close();
    }
    documents.$testReset();
  });

  // The memory store of @leyyo/document keeps a CAS like the servers, so the shared suite always
  // runs; on a fake clock, so leases end without waiting.
  lockStoreSuite('document memory', async () => {
    const clock = fakeLockClock();
    const store = documentLockStore(await memory(), { shouldCreateCollections: true, clock });
    await store.open();
    return {
      store,
      advance: (ms: number) => {
        clock.advance(ms);
      },
    };
  });

  test('[lock-t32] a lock whose holder stopped renewing is taken one lease after this store first saw its version', async () => {
    const clock = fakeLockClock();
    const db = await memory();
    // Two stores: two pods, each with its own clock and what it saw.
    const holder = documentLockStore(db, { shouldCreateCollections: true });
    const watcher = documentLockStore(db, { clock });
    await holder.open();
    await watcher.open();
    const fence = await holder.acquire('a', 1000);
    assert.equal(fence, 1);
    clock.advance(5000);
    // The first sight starts the watch, whatever time passed before it.
    assert.equal(await watcher.acquire('a', 1000), undefined);
    clock.advance(900);
    assert.equal(await watcher.acquire('a', 1000), undefined);
    clock.advance(100);
    assert.equal(await watcher.acquire('a', 1000), 2);
  });

  test('[lock-t33] a renewal makes a new version, so the watch of another store starts again', async () => {
    const clock = fakeLockClock();
    const db = await memory();
    const holder = documentLockStore(db, { shouldCreateCollections: true });
    const watcher = documentLockStore(db, { clock });
    await holder.open();
    await watcher.open();
    const fence = (await holder.acquire('a', 1000)) ?? 0;
    assert.equal(await watcher.acquire('a', 1000), undefined);
    clock.advance(800);
    assert.equal(await holder.renew('a', fence, 1000), true);
    clock.advance(800);
    assert.equal(await watcher.acquire('a', 1000), undefined);
    assert.equal(await watcher.holder('a'), fence);
  });

  test('[lock-t34] finds the document store by its name, and an unknown name is a developer error', async () => {
    await memory('billing');
    const store = documentLockStore('billing');
    await store.open();
    assert.equal(store.name, 'document:billing');
    await assert.rejects(
      documentLockStore('nope').open(),
      testMatch.error({ code: 'leyyo.lock.document.not-found' }),
    );
  });
});

// MongoDB runs when DOCUMENT_MONGODB_URL is set (ly-mongo of the leyyo catalog); every test
// gets a collection of its own.
const mongo = testTool.envOf('DOCUMENT_MONGODB');
const mongoUrl = mongo['url'];
describe.skipIf(mongoUrl === undefined)('mongodb', () => {
  let store: DocumentMongodb | undefined;
  const suffix = Date.now().toString(36);
  const made: string[] = [];

  beforeAll(async () => {
    store = DocumentMongodb.create('lock-mongodb')
      .configure({ url: mongoUrl ?? '', database: mongo['database'] ?? 'leyyo_test' })
      .attach();
    await store.connect();
  });

  afterAll(async () => {
    for (const name of made) {
      await store?.native.db(mongo['database'] ?? 'leyyo_test').dropCollection(name);
    }
    await store?.close();
    documents.$testReset();
  });

  lockStoreSuite('mongodb', async () => {
    count++;
    const collection = `lock_leases_${suffix}_${String(count)}`;
    made.push(collection);
    if (store === undefined) {
      throw new TypeError('the MongoDB store did not open');
    }
    const locks = documentLockStore(store, { collection, shouldCreateCollections: true });
    await locks.open();
    return { store: locks };
  });
});

// Couchbase runs when DOCUMENT_COUCHBASE_URL is set (ly-couchbase of the leyyo catalog); one
// collection for the file, emptied before each test.
const couchbase = testTool.envOf('DOCUMENT_COUCHBASE');
const couchbaseUrl = couchbase['url'];
describe.skipIf(couchbaseUrl === undefined)('couchbase', () => {
  let store: DocumentCouchbase | undefined;
  const collection = `lock_leases_${Date.now().toString(36)}`;

  beforeAll(async () => {
    store = DocumentCouchbase.create('lock-couchbase')
      .configure({
        url: couchbaseUrl ?? '',
        bucket: couchbase['bucket'] ?? 'leyyo_test',
        scope: '_default',
        username: couchbase['username'] ?? '',
        password: couchbase['password'] ?? '',
      })
      .attach();
    await store.connect();
    await store.collection(collection).ensureCollection();
  }, 120_000);

  afterAll(async () => {
    await store?.close();
    documents.$testReset();
  });

  lockStoreSuite('couchbase', async () => {
    if (store === undefined) {
      throw new TypeError('the Couchbase store did not open');
    }
    const leases = store.collection(collection);
    for (const found of await leases.find({ isConsistent: true })) {
      await leases.remove(found.key);
    }
    const locks = documentLockStore(store, { collection });
    await locks.open();
    return { store: locks };
  });
});
