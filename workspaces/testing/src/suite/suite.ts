import { setTimeout as sleep } from 'node:timers/promises';
import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import type { LockStore } from '@leyyo/lock';

/** What a test of the suite runs on: an empty, opened store and how its clock moves on. */
export interface LockSuiteSubject {
  readonly store: LockStore;
  /**
   * Moves the clock of the store `ms` milliseconds on: a fake clock's `advance`, or a real wait
   * (the default) for a store that measures leases with the clock of its server.
   */
  readonly advance?: (ms: number) => Promise<void> | void;
}

/** How the suite runs. */
export interface LockSuiteOptions {
  /**
   * The lease of the tests, in milliseconds: 600 by default, enough for a server on a busy
   * machine to answer within it, short enough to wait for.
   */
  readonly leaseMs?: number;
}

/** Gives the store of a test and how its clock moves on. */
type Open = () => Promise<{ store: LockStore; advance: (ms: number) => Promise<void> }>;

/** Taking and freeing keys, alone and in a race. */
function takingTests(open: Open, leaseMs: number): void {
  test('[lock-t3] a free key is taken with a fence, and the store names that fence as its holder', async () => {
    const { store } = await open();
    const fence = await store.acquire('a', leaseMs);
    assert.ok(fence !== undefined && fence > 0, `a fence above 0, not ${String(fence)}`);
    assert.equal(await store.holder('a'), fence);
  });
  test('[lock-t4] a held key refuses another acquirer', async () => {
    const { store } = await open();
    const fence = await store.acquire('a', leaseMs);
    assert.notEqual(fence, undefined);
    assert.equal(await store.acquire('a', leaseMs), undefined);
    assert.equal(await store.holder('a'), fence);
  });
  test('[lock-t5] a released key is free, and the next acquirer gets a higher fence', async () => {
    const { store } = await open();
    const first = await store.acquire('a', leaseMs);
    assert.ok(first !== undefined);
    assert.equal(await store.release('a', first), true);
    assert.equal(await store.holder('a'), undefined);
    const second = await store.acquire('a', leaseMs);
    assert.ok(second !== undefined && second > first, `${String(second)} above ${String(first)}`);
  });
  test('[lock-t10] of many acquirers at the same moment, exactly one gets the key', async () => {
    const { store } = await open();
    const fences = await Promise.all(
      Array.from({ length: 12 }, () => store.acquire('race', leaseMs)),
    );
    const winners = fences.filter((i) => i !== undefined);
    assert.equal(winners.length, 1, `one winner, not ${String(winners.length)}`);
    assert.equal(await store.holder('race'), winners[0]);
  });
  test('[lock-t11] keys are held apart: holding one leaves the others free', async () => {
    const { store } = await open();
    const a = await store.acquire('a', leaseMs);
    const b = await store.acquire('b', leaseMs);
    assert.notEqual(a, undefined);
    assert.notEqual(b, undefined);
    assert.equal(await store.release('a', a ?? 0), true);
    assert.equal(await store.holder('b'), b);
  });
}

/** Leases that are renewed or end by the clock of the store. */
function leaseTests(open: Open, leaseMs: number): void {
  test('[lock-t6] a renewal holds the key a whole lease longer, counted from the renewal', async () => {
    const { store, advance } = await open();
    const fence = await store.acquire('a', leaseMs);
    assert.ok(fence !== undefined);
    await advance(leaseMs * 0.6);
    assert.equal(await store.renew('a', fence, leaseMs), true);
    await advance(leaseMs * 0.6);
    // Past the first lease, inside the renewed one.
    assert.equal(await store.acquire('a', leaseMs), undefined);
    assert.equal(await store.holder('a'), fence);
  });
  test('[lock-t7] once the lease passed by the clock of the store, another acquirer takes the key with a higher fence', async () => {
    const { store, advance } = await open();
    const first = await store.acquire('a', leaseMs);
    assert.ok(first !== undefined);
    assert.equal(await store.acquire('a', leaseMs), undefined);
    await advance(leaseMs * 1.5);
    const second = await store.acquire('a', leaseMs);
    assert.ok(second !== undefined && second > first, `${String(second)} above ${String(first)}`);
    assert.equal(await store.holder('a'), second);
  });
  test('[lock-t8] a stale holder is refused: renew and release with its old fence fail and leave the new holder', async () => {
    const { store, advance } = await open();
    const stale = await store.acquire('a', leaseMs);
    assert.ok(stale !== undefined);
    assert.equal(await store.acquire('a', leaseMs), undefined);
    await advance(leaseMs * 1.5);
    const current = await store.acquire('a', leaseMs);
    assert.ok(current !== undefined);
    assert.equal(await store.renew('a', stale, leaseMs), false);
    assert.equal(await store.release('a', stale), false);
    assert.equal(await store.holder('a'), current);
    assert.equal(await store.renew('a', current, leaseMs), true);
  });
}

/** Fences: stale or unknown ones refused, and always rising. */
function fenceTests(open: Open, leaseMs: number): void {
  test('[lock-t9] a fence the key never had renews and releases nothing', async () => {
    const { store } = await open();
    const fence = await store.acquire('a', leaseMs);
    assert.ok(fence !== undefined);
    assert.equal(await store.renew('a', fence + 1, leaseMs), false);
    assert.equal(await store.release('a', fence + 1), false);
    assert.equal(await store.renew('b', fence, leaseMs), false);
    assert.equal(await store.release('b', fence), false);
    assert.equal(await store.holder('a'), fence);
  });
  test('[lock-t12] the fence of a key only rises, over many holders', async () => {
    const { store } = await open();
    let last = 0;
    for (let round = 0; round < 5; round++) {
      const fence = await store.acquire('a', leaseMs);
      assert.ok(fence !== undefined && fence > last, `${String(fence)} above ${String(last)}`);
      assert.equal(await store.release('a', fence), true);
      last = fence;
    }
  });
  test('[lock-t13] a key never taken has no holder, and its release frees nothing', async () => {
    const { store } = await open();
    assert.equal(await store.holder('never'), undefined);
    assert.equal(await store.release('never', 1), false);
    assert.equal(await store.renew('never', 1, leaseMs), false);
  });
  test('[lock-t14] a released lease renews no more', async () => {
    const { store } = await open();
    const fence = await store.acquire('a', leaseMs);
    assert.ok(fence !== undefined);
    assert.equal(await store.release('a', fence), true);
    assert.equal(await store.renew('a', fence, leaseMs), false);
    assert.equal(await store.holder('a'), undefined);
  });
}

/**
 * The tests every lock store passes: `lockStoreSuite('sql', async () => ({ store }))`. The factory
 * gives an empty, opened store for every test; a store on a fake clock gives its `advance`.
 */
export function lockStoreSuite(
  name: string,
  create: () => Promise<LockSuiteSubject>,
  options: LockSuiteOptions = {},
): void {
  const leaseMs = options.leaseMs ?? 600;
  const open: Open = async () => {
    const subject = await create();
    const advance = subject.advance;
    return {
      store: subject.store,
      advance: async (ms) => {
        await (advance === undefined ? sleep(ms) : advance(ms));
      },
    };
  };

  describe(`lock store: ${name}`, () => {
    takingTests(open, leaseMs);
    leaseTests(open, leaseMs);
    fenceTests(open, leaseMs);
  });
}
