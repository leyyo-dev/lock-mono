import type { LockClock } from '@leyyo/lock';

/** A clock that moves only when told: leases end in a test without waiting for them. */
export interface FakeLockClock extends LockClock {
  /** Moves the clock `ms` milliseconds on. */
  advance(ms: number): void;
}

class FakeLockClockImpl implements FakeLockClock {
  private _now: number;

  constructor(start: number) {
    this._now = start;
  }

  now(): number {
    return this._now;
  }

  advance(ms: number): void {
    this._now += ms;
  }
}

/** A new fake clock, at `start` milliseconds (0 by default); each call gives its own. */
export function fakeLockClock(start = 0): FakeLockClock {
  return new FakeLockClockImpl(start);
}
