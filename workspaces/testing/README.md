<!-- prettier-ignore-start -->
<!-- banner:start -->
```text
░██                    ░██
░██                    ░██
░██ ░███████  ░███████ ░██    ░██
░██░██    ░██░██    ░██░██   ░██
░██░██    ░██░██       ░███████
░██░██    ░██░██    ░██░██   ░██
░██ ░███████  ░███████ ░██    ░██

   ░██                        ░██   ░██
   ░██                        ░██
░████████░███████  ░███████░████████░██░████████  ░████████
   ░██  ░██    ░██░██         ░██   ░██░██    ░██░██    ░██
   ░██  ░█████████ ░███████   ░██   ░██░██    ░██░██    ░██
   ░██  ░██              ░██  ░██   ░██░██    ░██░██   ░███
    ░████░███████  ░███████    ░████░██░██    ░██ ░█████░██
                                                        ░██
                                                  ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 lock
🟩 testing
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental — 0.x, no stability promise yet.

# @leyyo/lock-testing

The test kit of the lock packages: a memory store, a fake clock, and the shared tests every lock
store passes.

```bash
npm install --save-dev vitest @leyyo/lock-testing
```

```ts
import { fakeLockClock, memoryLockStore } from '@leyyo/lock-testing';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';

const clock = fakeLockClock();
locks.use(memoryLockStore({ clock }));
clock.advance(31_000); // leases end without waiting

// In the tests of a store: an empty, opened store for every test.
lockStoreSuite('sql', async () => ({ store: await openedStore() }));
```

It is a test package: a dev dependency of tests only, never a dependency of production code. The
main entry needs no Vitest, so a script or an application's test kit can take the memory store;
the suite is under `/suite`.

## Exports

- `memoryLockStore({ clock? })`: the locks of one process, in memory; never for an application of
  several pods.
- `fakeLockClock(start?)`: a clock that moves only with `advance(ms)`; the memory store and the
  document store take it.
- `lockStoreSuite(name, create, { leaseMs? })` (`/suite`): acquire, contention, expiry by the clock
  of the store, renew, release, stale fences refused, many acquirers with one winner, rising fences.
  `create` gives `{ store, advance? }`; without `advance` the suite waits real time (leases of 600 ms).
