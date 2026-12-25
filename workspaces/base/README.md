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
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 lock
🟩 lease
🟩 fence
🟩 stable

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: stable — follows semantic versioning from 1.0.

# @leyyo/lock

A lock on a key that many pods share: a lease that ends by itself, a fence token that rises with
every holder, and a renewal loop for long work. The application attaches the store that holds the
locks: `@leyyo/lock-records` on the system records of any record store (PostgreSQL, MySQL, SQL
Server, Oracle, MongoDB, Couchbase, Cosmos DB, Firestore, DynamoDB), or `@leyyo/lock-cache` on
Redis.

```bash
npm install @leyyo/core @leyyo/lock @leyyo/lock-records @leyyo/entity @leyyo/record
```

## Use

```ts
import { locks } from '@leyyo/lock';
import { LockRecords } from '@leyyo/lock-records';

LockRecords.create().configure({ store: 'main' }).attach(); // once, in the setup of the application

// Takes the lock, renews it while the work runs, frees it afterwards.
await locks.withLock(
  'relay:outbox',
  async (lease) => {
    for (const batch of await outbox.pending()) {
      if (lease.signal.aborted) return; // the lock was lost: stop
      await sink.write(batch, { fence: lease.fence }); // the sink keeps the highest fence it saw
    }
  },
  { leaseMs: 30_000, waitMs: 0 },
);
```

By hand:

```ts
const lease = await locks.acquire('invoice:42', { leaseMs: 10_000, waitMs: 2_000 });
try {
  await locks.check(lease); // still mine?
  await invoices.close('42', { fence: lease.fence });
  await locks.renew(lease); // 10 s more, counted by the store's clock
} finally {
  await locks.release(lease);
}
const maybe = await locks.tryAcquire('invoice:42'); // undefined when another holder has it
```

| Method                              | What it does                                                                    |
| ----------------------------------- | ------------------------------------------------------------------------------- |
| `acquire(key, { leaseMs, waitMs })` | the lease; waits up to `waitMs` (0 by default), else `LockHeldError`            |
| `tryAcquire(key, { leaseMs })`      | the lease, or `undefined` when the key is held                                  |
| `renew(lease, leaseMs?)`            | holds it `leaseMs` longer from now; `LockLostError` when it was lost            |
| `release(lease)`                    | frees it; `LockLostError` when another holder took it since                     |
| `check(lease)`                      | `LockLostError` unless the store still names this fence as the holder           |
| `keepAlive(lease, everyMs?)`        | renews every third of the lease until released; aborts `lease.signal` when lost |
| `withLock(key, work, options)`      | acquire, keepAlive, work, release                                               |

## The fence

A lease can end while its holder still works: a long pause of the garbage collector, a network
split, a pod that froze. Then another holder takes the key, and two of them write. Every acquire
gives the key a new **fence**, above every fence it had before, also after a release; `renew`,
`release` and `check` with an old fence fail. The work hands `lease.fence` to what it writes, and
the resource refuses a fence below the highest it took (a `WHERE fence < $1` on the row, a
conditional write, a version header). The lock decides who works; the fence keeps a stale holder
from writing.

## Clocks

A lease is measured by the clock of the store (the database through `now()` of
`@leyyo/record`, Redis), never by the clock of the pod that asked, so pods whose clocks
differ agree on when a lease ended (lock-t41, lock-t7).
This process also counts the lease on its own monotonic clock, from the moment it sent the
acquire, so it gives up a lease before the store does. A late answer is never handed out: an
acquire or a renewal the store confirms after the lease ended here is freed at once (lock-t59,
lock-t63).

## Errors

| Error                           | When                                                                      |
| ------------------------------- | ------------------------------------------------------------------------- |
| `LockHeldError` (423)           | another holder kept the key for the whole wait; params `key`, `waitMs`    |
| `LockLostError` (409)           | the lease ended or another holder took the key; params `key`, `fence`     |
| `ServiceUnavailableError` (503) | the store did not answer within the wait, `acquireTimeoutMs` or the lease |

Once the store answered "held" in an acquire, a retry that runs out of the wait is a
`LockHeldError`, not a 503: the last retry only had the time left in the wait (lock-t62).

**Behaviour change (2026-12-25):** `tryAcquire`, and `acquire` and `withLock` without a `waitMs`,
wait at most `LockSettings.acquireTimeoutMs` (10 s) for the store, its open included, then throw
`ServiceUnavailableError`; before, a store that never answered kept them waiting without end. A lock
the store takes after that is freed (lock-t84).

Developer errors: `leyyo.lock.invalid-key` (a key is 1 to 191 characters),
`leyyo.lock.invalid-time`, `leyyo.lock.foreign-lease`, and those of the stores below.

## Stores by name

The application attaches each store with the setup of its package, under a name (`main` by
default): `LockRecords.create(name?).configure({ store, collection?, clockRefreshMs?, shouldCreateCollections? }).attach()` of
`@leyyo/lock-records`, `LockCache.create(name?).configure({ cache }).attach()` of
`@leyyo/lock-cache`, or `locks.attach(name, store)` for a store of its own. `locks.acquire`,
`tryAcquire` and `withLock` use `main`; `locks.get('audit')` gives the locks of another store, and
`renew`, `release`, `check` and `keepAlive` of `locks` go to the store that gave the lease.

Without an attached `main`, the first lock makes a memory one (`locks.attachMemory()` does it by
hand): in `development` and `test` with the developer warning `leyyo.lock.memory`; elsewhere it is
refused (`leyyo.lock.memory-refused`: at the start, or, in a process that never starts its locks,
at the first acquire on it or the call that made it; each store is checked and logged once)
unless a reason is given, `locks.attachMemory('main', { memory: { reason } })` or
`LOCK_MEMORY_REASON`, since every pod would hold its own locks. A taken name is
`leyyo.lock.name-taken`, another name never attached `leyyo.lock.unknown`, a name that is not
kebab-case `leyyo.lock.invalid-name`; a setup configured twice or attached without `configure` is
`leyyo.lock.{records|cache}.configured` / `.not-configured`.

## Config and settings

| Key                                        | Default                   | What it does                                           |
| ------------------------------------------ | ------------------------- | ------------------------------------------------------ |
| `LOCK_SCHEMA_ON_START`                     | `SCHEMA_ON_START` of core | makes the table or collection at the start             |
| `LOCK_MEMORY_REASON`                       | none                      | lets a memory store run outside development and test   |
| `leyyo.lock.LockSettings.leaseMs`          | `30000`                   | the lease when `acquire` is given none                 |
| `leyyo.lock.LockSettings.retryMs`          | `100`                     | the wait between two tries of an `acquire` that waits  |
| `leyyo.lock.LockSettings.acquireTimeoutMs` | `10000`                   | how long an acquire without a wait waits for the store |

The step `lock` of `leyyo run core.schema` makes the table or collection of the store (the store of
`@leyyo/lock-records` is also in the step of its collection, `records.lock.{store}`, which the
record layer registers; the command runs both, and making it twice is harmless; to run one step,
name `records.lock.main`, since the step `lock` works on the store `locks` has, which a `leyyo run`
may not); `LockHost` opens the store when the application gets ready and stops the renewal loops
at shutdown. Opening the records store checks that its collection exists (and makes it first where
`LOCK_SCHEMA_ON_START`, else `SCHEMA_ON_START`, else on in `development` and `test`, says so): in
staging and production a service started before the
schema step stops there with the developer error `leyyo.record.missing-collection`.

A store attached after `LockHost` ran (inside a ready hook that runs after it, or while the
application runs) is opened as it is attached, the same way: its table or collection first where
the config says so, then the open. One attached inside the start that cannot open stops the start;
while the application runs the failure is logged as an error, the `attach()` never throws for it,
and the next lock of the store opens it again.

## Tests

`locks.attachMemory()`, with `fakeLockClock()` of `@leyyo/lock-testing` for leases that end
without waiting:

```ts
const clock = fakeLockClock();
locks.attachMemory('main', { clock });
clock.advance(31_000); // every lease of 30 s ended
```
