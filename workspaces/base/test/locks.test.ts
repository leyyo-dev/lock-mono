import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, onTestFinished, test, vi } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  logger,
  ServiceUnavailableError,
  settings,
  testResets,
  timeLimits,
  config,
  developerWarnings,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import {
  type Lease,
  LockHeldError,
  LockHost,
  LockLostError,
  locks,
  LockSettings,
  type LockStore,
  memoryLockStore,
} from '@leyyo/lock';
import { fakeLockClock } from '@leyyo/lock-testing';

afterEach(() => {
  locks.$testReset();
  settings.$testReset();
});

/** A memory store on a fake clock, attached to `locks`. */
const attach = (): { store: LockStore; clock: ReturnType<typeof fakeLockClock> } => {
  const clock = fakeLockClock();
  const store = memoryLockStore({ clock });
  locks.attach('main', store);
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

  test('[lock-t51] an acquire acknowledgement after local expiry returns no lease and frees its fence', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const { store } = attach();
    const seen = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const acquire = store.acquire.bind(store);
    const late = vi.spyOn(store, 'acquire').mockImplementationOnce(async (...args) => {
      const fence = await acquire(...args);
      seen.resolve(undefined);
      await gate.promise;
      return fence;
    });
    const pending = locks.tryAcquire('a', { leaseMs: 100 });
    try {
      await seen.promise;
      await vi.advanceTimersByTimeAsync(101);
      gate.resolve(undefined);
      assert.equal(await pending, undefined);
      assert.equal(await store.holder('a'), undefined);
      assert.equal((await locks.acquire('a')).fence, 2);
    } finally {
      gate.resolve(undefined);
      await pending;
      late.mockRestore();
      vi.useRealTimers();
    }
  });

  test.each(['open', 'claim'] as const)(
    '[lock-t52] a pending store %s cannot exceed an explicit acquire wait',
    async (stage) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const { store } = attach();
      const entered = Promise.withResolvers<undefined>();
      const gate = Promise.withResolvers<undefined>();
      const afterGate = async <T>(work: Promise<T>): Promise<T> => {
        const result = await work;
        entered.resolve(undefined);
        await gate.promise;
        return result;
      };
      const openStore = store.open.bind(store);
      const acquireFence = store.acquire.bind(store);
      const open = vi.spyOn(store, 'open');
      const acquire = vi.spyOn(store, 'acquire');
      if (stage === 'open') {
        open.mockImplementationOnce(() => afterGate(openStore()));
      } else {
        acquire.mockImplementationOnce((...args) => afterGate(acquireFence(...args)));
      }
      const result: unknown[] = [];
      const pending = locks.acquire('a', { leaseMs: 1000, waitMs: 25 }).then(
        (lease) => result.push(lease),
        (error: unknown) => result.push(error),
      );
      try {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(26);
        assert.ok(result[0] instanceof ServiceUnavailableError);
        gate.resolve(undefined);
        await vi.advanceTimersByTimeAsync(1);
        assert.equal(await store.holder('a'), undefined);
        assert.equal(acquire.mock.calls.length, stage === 'open' ? 0 : 1);
      } finally {
        gate.resolve(undefined);
        await pending;
        open.mockRestore();
        acquire.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  test('[lock-t59] a store answer after the acquire wait ran out is freed, never handed out', async () => {
    const { store } = attach();
    const entered = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const acquireFence = store.acquire.bind(store);
    const acquire = vi.spyOn(store, 'acquire').mockImplementationOnce(async (...args) => {
      entered.resolve(undefined);
      await gate.promise;
      return acquireFence(...args);
    });
    // The wait's timer wins before the wait passed by the monotonic clock: Node timers may fire
    // about a millisecond early, so the late answer still falls inside the wait.
    const outlasts = vi.spyOn(timeLimits, 'outlasts').mockImplementationOnce(async () => {
      await entered.promise;
      return true;
    });
    onTestFinished(() => {
      gate.resolve(undefined);
      acquire.mockRestore();
      outlasts.mockRestore();
    });
    await assert.rejects(
      locks.acquire('a', { leaseMs: 60_000, waitMs: 60_000 }),
      ServiceUnavailableError,
    );
    gate.resolve(undefined);
    // The late answer took fence 1; the abandoned attempt frees it instead of handing it out.
    await testTool.until(
      async () =>
        acquire.mock.settledResults[0]?.type === 'fulfilled' &&
        (await store.holder('a')) === undefined,
    );
    assert.equal((await locks.tryAcquire('a'))?.fence, 2);
  });

  test('[lock-t84] a store that never answers ends tryAcquire, acquire and withLock without a wait, and a late lock is freed', async () => {
    const { store } = attach();
    settings.$testSet(LockSettings, { acquireTimeoutMs: 40 });
    const gate = Promise.withResolvers<undefined>();
    onTestFinished(() => {
      gate.resolve(undefined);
    });
    const acquireFence = store.acquire.bind(store);
    vi.spyOn(store, 'acquire').mockImplementation(async (...args) => {
      await gate.promise;
      return acquireFence(...args);
    });
    let ran = 0;
    const outcomes = await Promise.all(
      [
        locks.tryAcquire('a'),
        locks.acquire('b'),
        locks.withLock('c', () => Promise.resolve(ran++)),
      ].map((call) =>
        Promise.race([call.catch((e: unknown) => e), sleep(1000).then(() => 'hangs')]),
      ),
    );
    for (const outcome of outcomes) {
      assert.ok(outcome instanceof ServiceUnavailableError, String(outcome));
    }
    assert.equal(ran, 0);
    gate.resolve(undefined);
    await testTool.until(async () => {
      const holders = await Promise.all(['a', 'b', 'c'].map((key) => store.holder(key)));
      return holders.every((holder) => holder === undefined);
    });
    // The store took each key once (fence 1) before the freed attempts.
    vi.restoreAllMocks();
    assert.equal((await locks.tryAcquire('a'))?.fence, 2);
  });

  test('[lock-t62] a retry that runs out of the wait after a held answer throws LockHeldError, not 503', async () => {
    const { store } = attach();
    const gate = Promise.withResolvers<undefined>();
    const acquireFence = store.acquire.bind(store);
    const acquire = vi
      .spyOn(store, 'acquire')
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(async (...args) => {
        await gate.promise;
        return acquireFence(...args);
      });
    onTestFinished(() => {
      gate.resolve(undefined);
      acquire.mockRestore();
    });
    // The first call answers "held"; the retry after retryMs (100) has about 15 ms and stalls.
    const error = await locks.acquire('a', { leaseMs: 60_000, waitMs: 115 }).then(
      () => undefined,
      (e: unknown) => e,
    );
    assert.ok(error instanceof LockHeldError);
    assert.equal(error.params['key'], 'a');
    gate.resolve(undefined);
    // The stalled retry took fence 1 afterwards; it is freed, never handed out.
    await testTool.until(
      async () =>
        acquire.mock.settledResults[1]?.type === 'fulfilled' &&
        (await store.holder('a')) === undefined,
    );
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

  test('[lock-t18] refuses a bad key, a bad lease and a taken store name with developer errors', async () => {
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
        locks.attach('main', memoryLockStore());
      },
      testMatch.error({ code: 'leyyo.lock.name-taken' }),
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

  test('[lock-t49] release closes the local lease before the store confirms it', async () => {
    const { store } = attach();
    const lease = await locks.acquire('a', { leaseMs: 30_000 });
    const renewEntered = Promise.withResolvers<undefined>();
    const releaseEntered = Promise.withResolvers<undefined>();
    const finishRenew = Promise.withResolvers<undefined>();
    const finishRelease = Promise.withResolvers<undefined>();
    const renew = store.renew.bind(store);
    const release = store.release.bind(store);
    const renewing = vi.spyOn(store, 'renew').mockImplementationOnce(async (...args) => {
      renewEntered.resolve(undefined);
      await finishRenew.promise;
      return renew(...args);
    });
    const releasing = vi.spyOn(store, 'release').mockImplementationOnce(async (...args) => {
      releaseEntered.resolve(undefined);
      await finishRelease.promise;
      return release(...args);
    });
    const old = locks.renew(lease).then(
      () => undefined,
      (e: unknown) => e,
    );
    await renewEntered.promise;
    const pending = locks.release(lease);
    try {
      await releaseEntered.promise;
      assert.equal(lease.signal.aborted, true);
      await assert.rejects(locks.check(lease), LockLostError);
      await assert.rejects(locks.renew(lease), LockLostError);
      assert.throws(() => locks.keepAlive(lease), LockLostError);
      finishRenew.resolve(undefined);
      assert.ok((await old) instanceof LockLostError);
      assert.equal(renewing.mock.calls.length, 1);
    } finally {
      finishRenew.resolve(undefined);
      finishRelease.resolve(undefined);
      await Promise.all([old, pending]);
      renewing.mockRestore();
      releasing.mockRestore();
    }
  });

  test('[lock-t50] a stalled renewal aborts its lease at the local deadline', async () => {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
    });
    const { store } = attach();
    const lease = await locks.acquire('a', { leaseMs: 100 });
    const gate = Promise.withResolvers<boolean>();
    const renew = vi.spyOn(store, 'renew').mockReturnValueOnce(gate.promise);
    const stop = locks.keepAlive(lease, 20);
    try {
      await vi.advanceTimersByTimeAsync(120);
      assert.equal(renew.mock.calls.length, 1);
      assert.ok(lease.signal.reason instanceof LockLostError);
      gate.resolve(true);
      await vi.advanceTimersByTimeAsync(100);
      assert.equal(renew.mock.calls.length, 1);
      await assert.rejects(locks.check(lease), LockLostError);
    } finally {
      stop();
      gate.resolve(true);
      await vi.advanceTimersByTimeAsync(1);
      vi.useRealTimers();
      renew.mockRestore();
    }
  });

  test('[lock-t63] a renewal the store confirms after the lease ended here frees its fence', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const { store } = attach();
    const lease = await locks.acquire('a', { leaseMs: 100 });
    const gate = Promise.withResolvers<undefined>();
    const renewOnStore = store.renew.bind(store);
    const renew = vi.spyOn(store, 'renew').mockImplementationOnce(async (...args) => {
      await gate.promise;
      return renewOnStore(...args);
    });
    const result: unknown[] = [];
    const renewing = locks.renew(lease, 60_000).then(
      () => result.push(undefined),
      (error: unknown) => result.push(error),
    );
    try {
      await vi.advanceTimersByTimeAsync(101);
      assert.ok(result[0] instanceof LockLostError);
      // The store's clock has not moved, so the late renewal holds the key for 60 s there.
      gate.resolve(undefined);
      await vi.advanceTimersByTimeAsync(1);
      await testTool.flush();
      assert.equal(renew.mock.settledResults[0]?.type, 'fulfilled');
      assert.equal(await store.holder('a'), undefined);
    } finally {
      gate.resolve(undefined);
      await renewing;
      renew.mockRestore();
      vi.useRealTimers();
    }
  });

  test.each([false, true])(
    '[lock-t58] a stalled holder check returns at its deadline (lease renewed=%s)',
    async (renewed) => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const { store } = attach();
      const lease = await locks.acquire('a', { leaseMs: 100 });
      const entered = Promise.withResolvers<undefined>();
      const gate = Promise.withResolvers<number | undefined>();
      const holder = vi.spyOn(store, 'holder').mockImplementationOnce(() => {
        entered.resolve(undefined);
        return gate.promise;
      });
      const result: unknown[] = [];
      const checking = locks.check(lease).then(
        () => {
          result.push(undefined);
        },
        (error: unknown) => {
          result.push(error);
        },
      );
      try {
        await entered.promise;
        if (renewed) {
          await locks.renew(lease, 300);
        }
        await vi.advanceTimersByTimeAsync(120);
        assert.equal(result.length, 1);
        assert.ok(
          renewed
            ? result[0] instanceof ServiceUnavailableError
            : result[0] instanceof LockLostError,
        );
        assert.equal(lease.signal.aborted, !renewed);
      } finally {
        gate.resolve(lease.fence);
        await checking;
        await locks.release(lease);
        holder.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  test('[lock-t20] a lease that passed by the clock of the process is lost without asking the store', async () => {
    const asked: string[] = [];
    const store = memoryLockStore();
    locks.attach('main', {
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

  test.each([false, true])(
    '[lock-t53] a stalled release bounds withLock and preserves a work error (work fails=%s)',
    async (workFails) => {
      vi.useFakeTimers({
        toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'],
      });
      const { store } = attach();
      const entered = Promise.withResolvers<undefined>();
      const gate = Promise.withResolvers<boolean>();
      const release = vi.spyOn(store, 'release').mockImplementationOnce(() => {
        entered.resolve(undefined);
        return gate.promise;
      });
      const failure = new RangeError('work failed');
      const result: unknown[] = [];
      const done = locks
        .withLock('a', () => (workFails ? Promise.reject(failure) : Promise.resolve(1)), {
          leaseMs: 100,
        })
        .then(
          (value) => result.push(value),
          (error: unknown) => result.push(error),
        );
      try {
        await entered.promise;
        await vi.advanceTimersByTimeAsync(101);
        assert.equal(result.length, 1);
        if (workFails) {
          assert.equal(result[0], failure);
        } else {
          assert.ok(result[0] instanceof ServiceUnavailableError);
        }
      } finally {
        gate.resolve(true);
        await done;
        release.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  test('[lock-t60] a heartbeat renewal that lands after the owner released logs no lost lock', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const lines = logger.$testCapture();
    const { store } = attach();
    const entered = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const renewed = Promise.withResolvers<undefined>();
    const renewOnStore = store.renew.bind(store);
    const renew = vi.spyOn(store, 'renew').mockImplementationOnce(async (...args) => {
      entered.resolve(undefined);
      await gate.promise;
      const result = await renewOnStore(...args);
      renewed.resolve(undefined);
      return result;
    });
    onTestFinished(() => {
      gate.resolve(undefined);
      renew.mockRestore();
      vi.useRealTimers();
      logger.$testReset();
    });
    let held: Lease | undefined;
    const done = locks.withLock(
      'a',
      async (lease) => {
        held = lease;
        await entered.promise;
        return lease.fence;
      },
      { leaseMs: 5000, renewEveryMs: 20 },
    );
    await vi.advanceTimersByTimeAsync(21);
    assert.equal(await done, 1);
    gate.resolve(undefined);
    await renewed.promise;
    await testTool.flush();
    assert.equal(held?.signal.aborted, true);
    assert.deepEqual(
      lines.filter((l) => l.level === 'warn').map((l) => l.message),
      [],
    );
    assert.equal(await store.holder('a'), undefined);
  });

  test('[lock-t61] an unconfirmed release after failed work is logged as unconfirmed, not as lost', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const lines = logger.$testCapture();
    const { store } = attach();
    const entered = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<boolean>();
    const release = vi.spyOn(store, 'release').mockImplementationOnce(() => {
      entered.resolve(undefined);
      return gate.promise;
    });
    onTestFinished(() => {
      gate.resolve(true);
      release.mockRestore();
      vi.useRealTimers();
      logger.$testReset();
    });
    const failure = new RangeError('work failed');
    const done = locks.withLock('a', () => Promise.reject(failure), { leaseMs: 100 });
    const rejected = assert.rejects(done, (e: unknown) => e === failure);
    await entered.promise;
    await vi.advanceTimersByTimeAsync(101);
    await rejected;
    assert.deepEqual(
      lines.filter((l) => l.level === 'warn').map((l) => l.message),
      ['the release of the lock of failed work was not confirmed'],
    );
  });

  test('[lock-t54] withLock validates renewal before taking a fence and supports short leases', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const { store } = attach();
    const acquire = vi.spyOn(store, 'acquire');
    try {
      await assert.rejects(
        locks.withLock('a', () => Promise.resolve(0), { renewEveryMs: 0 }),
        testMatch.error({ code: 'leyyo.lock.invalid-time' }),
      );
      assert.equal(acquire.mock.calls.length, 0);
      assert.equal(
        await locks.withLock('a', (lease) => Promise.resolve(lease.fence), { leaseMs: 2 }),
        1,
      );
      assert.equal(await store.holder('a'), undefined);
    } finally {
      vi.useRealTimers();
      acquire.mockRestore();
    }
  });

  test('[lock-t55] an invalid keepAlive change preserves the current renewal timer', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const { store } = attach();
    const renew = vi.spyOn(store, 'renew');
    const lease = await locks.acquire('a', { leaseMs: 120 });
    const stop = locks.keepAlive(lease, 20);
    try {
      assert.throws(
        () => locks.keepAlive(lease, 0),
        testMatch.error({ code: 'leyyo.lock.invalid-time' }),
      );
      await vi.advanceTimersByTimeAsync(21);
      assert.equal(renew.mock.calls.length, 1);
    } finally {
      stop();
      await locks.release(lease);
      vi.useRealTimers();
      renew.mockRestore();
    }
  });

  test('[lock-t56] manual renewals and the heartbeat cannot reorder writes for one lease', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const { store, clock } = attach();
    const lease = await locks.acquire('a', { leaseMs: 5000 });
    const entered = Promise.withResolvers<undefined>();
    const gate = Promise.withResolvers<undefined>();
    const renew = store.renew.bind(store);
    const writes = vi.spyOn(store, 'renew').mockImplementationOnce(async (...args) => {
      entered.resolve(undefined);
      await gate.promise;
      return renew(...args);
    });
    const first = locks.renew(lease, 1000);
    await entered.promise;
    const second = locks.renew(lease, 2000);
    const stop = locks.keepAlive(lease, 20);
    try {
      await vi.advanceTimersByTimeAsync(21);
      const writesBeforeConfirmation = writes.mock.calls.length;
      stop();
      gate.resolve(undefined);
      await Promise.all([first, second]);
      assert.equal(writesBeforeConfirmation, 1);
      assert.deepEqual(
        writes.mock.calls.map((args) => args[2]),
        [1000, 2000],
      );
      clock.advance(1500);
      assert.equal(await store.holder('a'), lease.fence);
    } finally {
      stop();
      gate.resolve(undefined);
      await Promise.allSettled([first, second]);
      await locks.release(lease);
      writes.mockRestore();
      vi.useRealTimers();
    }
  });

  test('[lock-t57] an obsolete stop callback cannot hide its replacement from shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    const { store } = attach();
    const lease = await locks.acquire('a', { leaseMs: 5000 });
    const renew = vi.spyOn(store, 'renew');
    const obsolete = locks.keepAlive(lease, 10);
    const replacement = locks.keepAlive(lease, 20);
    try {
      obsolete();
      locks.stop();
      await vi.advanceTimersByTimeAsync(100);
      assert.equal(renew.mock.calls.length, 0);
    } finally {
      replacement();
      await locks.release(lease);
      renew.mockRestore();
      vi.useRealTimers();
    }
  });

  test('[lock-t23] the renewal loop holds the key past its first lease while the work runs', async () => {
    locks.attachMemory();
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

describe('stores by name', () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await testResets.$testRun();
  });

  test('[lock-t64] without an attached main a memory main is made in test; another name must be attached', async () => {
    const lease = await locks.acquire('a');
    assert.equal(locks.get().storeName, 'memory');
    assert.equal(locks.isConfigured, true);
    await locks.release(lease);
    assert.throws(() => locks.get('audit'), testMatch.error({ code: 'leyyo.lock.unknown' }));
    assert.throws(
      () => locks.attach('Audit', memoryLockStore()),
      testMatch.error({ code: 'leyyo.lock.invalid-name' }),
    );
  });

  test('[lock-t65] stores of two names hold their keys apart; a lease goes back to the store that gave it', async () => {
    locks.attachMemory();
    const audit = locks.attachMemory('audit');
    assert.equal(locks.get('audit'), audit);
    testMatch.same(locks.names, ['main', 'audit']);
    const main = await locks.acquire('a');
    const other = await audit.acquire('a');
    await locks.release(other);
    await assert.rejects(
      audit.release(main),
      testMatch.error({ code: 'leyyo.lock.foreign-lease' }),
    );
    await locks.release(main);
  });

  test('[lock-t66] a memory store outside development and test needs a reason', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    locks.attachMemory();
    await assert.rejects(
      testTool.lifecycle([LockHost]).start(),
      testMatch.error({ code: 'leyyo.lock.memory-refused' }),
    );
    await testResets.$testRun();
    locks.attachMemory('main', { memory: { reason: 'one pod' } });
    const lifecycle = testTool.lifecycle([LockHost]);
    await lifecycle.start();
    await lifecycle.stop();
  });

  test('[lock-t76] an empty reason of the option never hides the variable: the memory store runs and is logged once with the reason of the variable', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    config.load({ sources: [testTool.source({ LOCK_MEMORY_REASON: 'a preview deploy' })] });
    onTestFinished(() => {
      config.$testReset();
    });
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
    });
    locks.attachMemory('main', { memory: { reason: ' ' } });
    const lifecycle = testTool.lifecycle([LockHost]);
    await lifecycle.start();
    await lifecycle.stop();
    assert.deepEqual(
      warned.mock.calls
        .filter((c) => c[0] === 'leyyo.lock.memory.exception')
        .map((c) => c[2]?.['reason']),
      ['a preview deploy'],
    );
  });

  test('[lock-t77] in a process that never starts its locks the first acquire of a memory store is checked: refused without a reason and nothing held, logged once with one', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    const warned = vi.spyOn(developerWarnings, 'warn');
    onTestFinished(() => {
      warned.mockRestore();
      config.$testReset();
    });
    const logged = (): (Record<string, unknown> | undefined)[] =>
      warned.mock.calls.filter((c) => c[0] === 'leyyo.lock.memory.exception').map((c) => c[2]);
    const refused = testMatch.error({ code: 'leyyo.lock.memory-refused' });
    const early = locks.attachMemory('early');
    // Before the config stage the variable cannot be read: nothing is decided yet.
    await early.release(await early.acquire('a'));
    config.load({ sources: [testTool.source({})] });
    await assert.rejects(early.acquire('a'), refused);
    // An attached memory store, and the main a lock would make.
    const bare = locks.attachMemory('bare');
    await assert.rejects(bare.acquire('a'), refused);
    await assert.rejects(bare.tryAcquire('a'), refused);
    await assert.rejects(
      bare.withLock('a', () => Promise.resolve()),
      refused,
    );
    await assert.rejects(locks.acquire('a'), refused);
    assert.equal(locks.find(), undefined, 'a refused main is not kept');
    assert.deepEqual(logged(), []);

    const stated = locks.attachMemory('stated', { memory: { reason: 'one pod' } });
    const lease = await stated.acquire('a');
    assert.equal(await stated.tryAcquire('a'), undefined, 'the key is held');
    await stated.release(lease);
    await stated.withLock('a', () => Promise.resolve());
    const one = logged();
    assert.deepEqual(
      one.map((i) => [i?.['locks'], i?.['reason']]),
      [['stated', 'one pod']],
    );
    assert.match(String(one[0]?.['hint']), /taken as given and cannot be checked/);
  });

  test('[lock-t67] a memory main made by a lock after the start in production fails that lock', async () => {
    vi.stubEnv('DEPLOY_ENV', 'production');
    const lifecycle = testTool.lifecycle([LockHost]);
    await lifecycle.start();
    onTestFinished(async () => {
      await lifecycle.stop();
    });
    await assert.rejects(
      locks.acquire('a'),
      testMatch.error({ code: 'leyyo.lock.memory-refused' }),
    );
    assert.equal(locks.find(), undefined, 'a refused main is not kept');
  });
});
