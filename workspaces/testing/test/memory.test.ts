import { describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import { memoryLockStore } from '@leyyo/lock';
import { fakeLockClock } from '@leyyo/lock-testing';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';

// On a fake clock: leases end without waiting.
lockStoreSuite('memory, fake clock', () => {
  const clock = fakeLockClock();
  return Promise.resolve({
    store: memoryLockStore({ clock }),
    advance: (ms: number) => {
      clock.advance(ms);
    },
  });
});

// On the clock of the process, as the stores of servers run the suite.
lockStoreSuite('memory, real clock', () => Promise.resolve({ store: memoryLockStore() }), {
  leaseMs: 100,
});

describe('fake clock', () => {
  test('[lock-t27] moves only when told, and each clock keeps its own time', () => {
    const one = fakeLockClock(1000);
    const two = fakeLockClock();
    assert.equal(one.now(), 1000);
    one.advance(250);
    assert.equal(one.now(), 1250);
    assert.equal(two.now(), 0);
  });
});
