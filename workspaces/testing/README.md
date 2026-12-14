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
🟩 stable
🟩 node-only

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

Runtime: Node.js only (test tooling).

# @leyyo/lock-testing

The test kit of the lock packages: a fake clock and the shared tests every lock store passes; the
memory store is in `@leyyo/lock` (`locks.attachMemory()`, `memoryLockStore()`).

```bash
npm install --save-dev vitest @leyyo/lock-testing
```

```ts
import { locks } from '@leyyo/lock';
import { fakeLockClock } from '@leyyo/lock-testing';
import { lockStoreSuite } from '@leyyo/lock-testing/suite';

const clock = fakeLockClock();
locks.attachMemory('main', { clock }); // the memory store of @leyyo/lock
clock.advance(31_000); // leases end without waiting

// In the tests of a store: an empty, opened store for every test.
lockStoreSuite('sql', async () => ({ store: await openedStore() }));
```

It is a test package: a dev dependency of tests only, never a dependency of production code. The
main entry needs no Vitest, so a script or an application's test kit can take the fake clock; the
suite is under `/suite`.

## Exports

- `fakeLockClock(start?)`: a clock that moves only with `advance(ms)`; the memory store takes it.
- `lockStoreSuite(name, create, { leaseMs? })` (`/suite`): acquire, contention, expiry by the clock
  of the store, renew, release, stale fences refused, many acquirers with one winner, rising fences.
  `create` gives `{ store, advance? }`; without `advance` the suite waits real time (leases of 600 ms).
