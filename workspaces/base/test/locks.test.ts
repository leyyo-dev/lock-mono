import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { settings } from '@leyyo/core';
import { testMatch } from '@leyyo/core/testing';
import { LockHeldError, LockLostError, locks, type LockStore } from '@leyyo/lock';
import { fakeLockClock, memoryLockStore } from '@leyyo/lock-testing';

afterEach(() => {
  locks.$testReset();
  settings.$testReset();
});

/** A memory store on a fake clock, attached to `locks`. */
const attach = (): { store: LockStore; clock: ReturnType<typeof fakeLockClock> } => {
  const clock = fakeLockClock();
  const store = memoryLockStore({ clock });
  locks.use(store);
  return { store, clock };
};

describe('acquire', () => {
  test('[lock-t15] gives a lease with its key, fence and lease; a held key gives none to tryAcquire', async () => {
    attach();
    const lease = await locks.acquire('invoice:42', { leaseMs: 5000 });
    assert.equal(lease.key, 'invoice:42');
    assert.equal(lease.fence, 1);
    assert.equal(lease.leaseMs, 5000);
    assert.equal(lease.signal.aborted, false);
    assert.equal(await locks.tryAcquire('invoice:42'), undefined);
  });

  test('[lock-t16] waits up to waitMs and takes the key once its holder frees it', async () => {
    attach();
    const first = await locks.acquire('a', { leaseMs: 5000 });
    setTimeout(() => {
      void locks.release(first);
    }, 30);
    const second = await locks.acquire('a', { leaseMs: 5000, waitMs: 2000 });
    assert.equal(second.fence, 2);
  });

  test('[lock-t17] throws LockHeldError with the key when the wait passes', async () => {
    attach();
    await locks.acquire('a', { leaseMs: 5000 });
    const error = await locks.acquire('a', { waitMs: 50 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(error instanceof LockHeldError);
    assert.equal(error.params['key'], 'a');
  });

  test('[lock-t18] refuses a bad key, a bad lease and a missing store with developer errors', async () => {
    await assert.rejects(locks.acquire('a'), testMatch.error({ code: 'leyyo.lock.no-store' }));
    attach();
    await assert.rejects(locks.acquire(''), testMatch.error({ code: 'leyyo.lock.invalid-key' }));
    await assert.rejects(
      locks.acquire('x'.repeat(192)),
      testMatch.error({ code: 'leyyo.lock.invalid-key' }),
    );
    await assert.rejects(
      locks.acquire('a', { leaseMs: 0 }),
      testMatch.error({ code: 'leyyo.lock.invalid-time' }),
    );
    assert.throws(
      () => {
        locks.use(memoryLockStore());
      },
      testMatch.error({ code: 'leyyo.lock.store-set' }),
    );
  });
});

describe('a stale holder', () => {
  test('[lock-t19] renew, release and check with a lease whose key another holder took throw LockLostError and abort its signal', async () => {
    const { clock } = attach();
    const stale = await locks.acquire('a', { leaseMs: 1000 });
    await locks.check(stale);
    clock.advance(1500);
    const current = await locks.acquire('a', { leaseMs: 1000 });
    assert.ok(current.fence > stale.fence);
    await assert.rejects(locks.check(stale), LockLostError);
    assert.ok(stale.signal.aborted);
    assert.ok(stale.signal.reason instanceof LockLostError);
    await assert.rejects(locks.release(stale), LockLostError);
    await locks.check(current);
    await locks.renew(current);
  });

  test('[lock-t20] a lease that passed by the clock of the process is lost without asking the store', async () => {
    const asked: string[] = [];
    const store = memoryLockStore();
    locks.use({
      ...store,
      name: 'counting',
      open: () => store.open(),
      acquire: (k, ms) => store.acquire(k, ms),
      renew: (k, f, ms) => {
        asked.push('renew');
        return store.renew(k, f, ms);
      },
      release: (k, f) => store.release(k, f),
      holder: (k) => store.holder(k),
    });
    const lease = await locks.acquire('a', { leaseMs: 20 });
    await sleep(40);
    await assert.rejects(locks.renew(lease), LockLostError);
    assert.deepEqual(asked, []);
  });
});

describe('withLock and keepAlive', () => {
  test('[lock-t21] withLock runs the work with the lease, frees the key and gives the result', async () => {
    attach();
    const result = await locks.withLock('a', async (lease) => {
      assert.equal(await locks.tryAcquire('a'), undefined);
      return lease.fence * 10;
    });
    assert.equal(result, 10);
    const next = await locks.tryAcquire('a');
    assert.equal(next?.fence, 2);
  });

  test('[lock-t22] withLock frees the key when the work throws, and throws the work error', async () => {
    attach();
    await assert.rejects(
      locks.withLock('a', () => Promise.reject(new RangeError('boom'))),
      RangeError,
    );
    assert.notEqual(await locks.tryAcquire('a'), undefined);
  });

  test('[lock-t23] the renewal loop holds the key past its first lease while the work runs', async () => {
    locks.use(memoryLockStore());
    const result = await locks.withLock(
      'a',
      async (lease) => {
        await sleep(250);
        assert.equal(await locks.tryAcquire('a'), undefined);
        await locks.check(lease);
        return lease.signal.aborted;
      },
      { leaseMs: 100 },
    );
    assert.equal(result, false);
  });

  test('[lock-t24] the renewal loop aborts the signal with LockLostError once another holder took the key', async () => {
    const { clock } = attach();
    const lease = await locks.acquire('a', { leaseMs: 1000 });
    const stop = locks.keepAlive(lease, 10);
    clock.advance(1500);
    await locks.acquire('a', { leaseMs: 1000 });
    for (let tries = 0; tries < 100 && !lease.signal.aborted; tries++) {
      await sleep(10);
    }
    stop();
    assert.ok(lease.signal.reason instanceof LockLostError);
  });

  test('[lock-t25] withLock throws LockLostError after work that lost its lock', async () => {
    const { clock } = attach();
    await assert.rejects(
      locks.withLock(
        'a',
        async () => {
          clock.advance(1500);
          await locks.acquire('a', { leaseMs: 1000 });
        },
        { leaseMs: 1000 },
      ),
      LockLostError,
    );
  });
});
