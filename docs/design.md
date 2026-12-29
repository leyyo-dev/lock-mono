# Design

Designed and built on 2026-12-02 (lock-1 of `common-mono/docs/todo.md`, the user's decision on
Claude's proposal; review 2, finding family 5.1). The first user is caller-idempotency (server-40);
moving the hand-written leases of seven repositories onto it is lock-2.

## 1. What it is

A lease on a key that many pods share: one holder at a time, a lease that ends by itself, a
**fence token** that rises with every holder, and a renewal loop for long work.

| Need                                                                 | Where                                                         |
| -------------------------------------------------------------------- | ------------------------------------------------------------- |
| One pod at a time does a piece of work (a relay, a run, a migration) | this monorepo                                                 |
| A request runs once across pods (`Idempotency-Key`)                  | caller-idempotency, on this monorepo                          |
| A job runs once at a time                                            | delayed-mono, scheduler-mono (their own claims today; lock-2) |
| A store's own atomic write (`SET NX` of a cache entry)               | the store itself, not a lock                                  |

## 2. Packages

| Workspace            | Package               | Role                                                                                                        |
| -------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------- |
| `workspaces/base`    | `@leyyo/lock`         | `locks` (acquire, renew, release, check, keepAlive, withLock), the store contract, errors, the memory store |
| `workspaces/testing` | `@leyyo/lock-testing` | the fake clock; `lockStoreSuite` under `/suite` (Vitest)                                                    |
| `workspaces/records` | `@leyyo/lock-records` | the collection `lock.leases` (`leyyo_lock_leases`) on any record store, by revision                         |
| `workspaces/cache`   | `@leyyo/lock-cache`   | Redis `SET NX PX` and scripts, on a connection of `@leyyo/cache`                                            |

`@leyyo/lock` and `@leyyo/lock-testing` are stable (2.0.x, the user, 2026-12-07: a package that is
no driver is stable); the stores are experimental drivers (0.x). The application attaches its stores
by name with the setups of the store convention (common-mono `docs/stores.md`, lock-47):
`LockRecords.create(name?).configure({ store: 'billing' }).attach()` names a record store,
`LockCache.create(name?).configure({ cache: 'main' }).attach()` a Redis connection, by name, token
or the connection itself (`g:prv.6.3`); this repository is no data source area (`dsr` does not
apply), so it has no driver config classes of its own. `locks` keeps the stores by name: its own
calls use `main`, `locks.get(name)` another; a lease remembers its store. Without an attached
`main` the first lock makes a memory one, with a developer warning in `development` and `test`,
refused elsewhere without a reason (`LOCK_MEMORY_REASON`), as the outbox does. The check runs at
the start (`LockHost`, `locks.start`); a process that never starts its locks has no start to fail
at, so there the first acquire on a memory store checks it, and a memory `main` is checked when a
call makes it (the user, 2026-12-23): refused, the call fails, nothing is held and a `main` it
would have made is not kept; allowed, the line `leyyo.lock.memory.exception` is logged then (now
with a `hint`). Each store is checked and logged once, whichever path comes first; a later acquire
costs one lookup. An acquire before the config stage is not checked yet (the variable cannot be
read there); the start or the next acquire is. An empty option no longer hides the variable
(before, `memory: { reason: '' }` was refused although `LOCK_MEMORY_REASON` was set). The memory store
lives in `@leyyo/lock` for that; `@leyyo/lock-testing` keeps the fake clock and the suite.
`locks.use`, `recordsLockStore` and `cacheLockStore` of the public API are gone (no deprecation
before the first npm release).

`@leyyo/lock-sql` and `@leyyo/lock-document` (0.1.0, on Verdaccio only, released and replaced on
2026-12-02) are deleted: nothing outside this repository depended on them, so they get no
deprecation; section 8 says why.

## 3. The API

```ts
LockRecords.create().configure({ store: 'main' }).attach();
const lease = await locks.acquire('invoice:42', { leaseMs: 10_000, waitMs: 2_000 });
lease.key;
lease.fence;
lease.leaseMs;
lease.signal;
await locks.renew(lease);
await locks.check(lease);
await locks.release(lease);
const stop = locks.keepAlive(lease); // every third of the lease
await locks.withLock('relay:outbox', (lease) => work(lease.fence), { leaseMs: 30_000 });
```

- **Fence.** A positive integer per key, above every fence the key had, also after a release
  (the record stays with its last fence; Redis counts the server's time). The
  lease exposes it, so the caller hands it to the guarded write and the resource refuses a lower
  one. `renew`, `release` and `check` with an old fence throw `LockLostError`.
- **Errors.** `LockHeldError extends LockedError` (423) when the wait passed; `LockLostError
extends ConflictError` (409) when the lease ended or another holder took the key. One class per
  kind (`err`); the key and the fence are params. Mistakes of the caller are `DeveloperError`s.
- A positive `waitMs` includes the store open and claim. A store that does not confirm within
  it yields `ServiceUnavailableError`, and the abandoned attempt never hands out a lease: a fence
  its store call still returns is freed. A confirmed contention timeout remains `LockHeldError`.
- Without a wait the one try is bounded by `LockSettings.acquireTimeoutMs` (10 s), its late fence
  freed the same way. The Redis store bounds each script itself (2 s), since a script goes to the
  driver's client past the limits of `@leyyo/cache`.
- **Release.** The local signal aborts and renewal stops as soon as release begins. The
  store then frees only the given fence. Release of a lost lock throws, because work under its
  lease may have overlapped the next holder's work. Release confirmation is bounded by the lease
  duration. `withLock` preserves the work's own error. It validates renewal options before acquire.
- **Keys.** 1 to 191 characters: within the key column of every record store (MySQL's is
  `VARCHAR(250)` of utf8mb4) and of every index.
- **Settings and config.** `LockSettings.leaseMs` (30 s), `retryMs` (100 ms) and
  `acquireTimeoutMs` (10 s), changeable while
  the application runs; `LOCK_SCHEMA_ON_START` (on-demand config) for the schema at start, as
  `DELAYED_SCHEMA_ON_START`.
- **Lifecycle.** `LockHost` opens the store at ready (its schema first where the config says so)
  and stops the renewal loops at shutdown; leases still held then end by themselves. The schema
  step `lock` of `leyyo run core.schema` makes the collection (`ensure()` of the record layer).
- **A store attached after the start** (record-39, built 2026-12-23). Before, `locks.start()`
  opened the stores attached by then and nothing else: one attached inside a ready hook after the
  host's, or while the application runs, was neither opened nor reported, and in `development`
  and `test` its table was never made, so its first lock failed with
  `leyyo.record.missing-collection`. Now `locks` opens such a store as it is attached, the way
  the start does: its schema first where `LOCK_SCHEMA_ON_START` / `SCHEMA_ON_START` says so, then
  `open()`, both inside the one open of the store, so a lock taken meanwhile waits for the table
  too. The opens are kept by a watch of `@leyyo/core` (`createAttachWatch`): `LockHost.startLate`
  (`verify`) waits for those begun inside the start, and one that cannot open stops the start as
  `LockHost.start` does; after the start a failure is logged as an error (`a lock store attached
after the start failed to open`), never thrown into the caller of `attach()`, and the next lock
  of the store opens it again. The memory check (prd.12) of a memory store attached late stays
  where it was, at the attach. `locks.stop()` ends it: a store attached after the shutdown waits
  for its first lock. No store keeps a connection of its own: the records store goes through the
  record store of its name, and the Redis store calls `connect()` of the cache connection only
  while it is not connected, which shares the open the cache's host began (lock-t78 to lock-t80).

## 4. Clocks

A lease is measured by the clock of the store, never by the pod's: two pods whose clocks differ by
a minute still agree on when a lease ended.

| Store   | Clock                                                                                     |
| ------- | ----------------------------------------------------------------------------------------- |
| Records | `now()` of the record layer: the record store's clock (the capability table of section 5) |
| Redis   | `PX` of the key; the fence also counts `TIME`                                             |
| Memory  | `Date.now`, or a fake clock                                                               |

On top, `locks` counts each lease on the process's monotonic clock from the moment it sent the
acquire or the renewal, and refuses `renew` and `check` once that passed without asking the store:
the store's lease starts later, so the holder always gives up first.
Renewal writes are serialized per lease. The heartbeat skips a tick while a renewal is pending,
and a superseded stop callback leaves the current timer registered. A renewal must confirm
before the local lease deadline. A reply received after local release or expiry cannot revive
the lease; a heartbeat renewal that fails because the owner began the release is not a lost
lock and logs nothing. An acquire reply received after its local lease window is discarded, with a
best-effort release of just that fence. Holder checks wait no longer than the deadline observed
at submission, even when another renewal extends the lease during the read.

## 5. The records store

Built on 2026-12-02 (common-mono todo entity-681, the first user of the record layer after
caller-idempotency). `LockRecords.configure({ store, collection?, clockRefreshMs? })` defines
`RecordCollection.define({ namespace: 'lock', name: collection ?? 'leases', store })`, written
`leyyo_lock_leases` by default: one record per key, its body `{ fence, heldUntil, token? }` in epoch
milliseconds by the store's clock, `heldUntil: 0` once released. No TTL and no index: a record stays after a
release so the fence of its key only rises, and every call reads one key.

- **acquire**: `get`, then `insertIfAbsent` with fence 1 when the key was never taken; a record
  whose `heldUntil` is at or before `now()` is taken with `update` at the revision read, fence + 1.
  Of two pods that read the same free key, one writes; the other reads again (three tries) and
  finds it held.
- **renew**: `update` at the revision to `now() + leaseMs`, only while the fence matches and the
  lease has not ended. **release**: `update` to `heldUntil: 0` while the fence matches, also after
  the lease ended when nobody took the key; a second release of the same fence answers `true`
  (the old SQL store's answer). **holder**: the fence while `heldUntil` is after `now()`.
- **An acquire whose write failed** (2026-12-25) may hold the key with no holder. It carries a
  `token`, and `_settle` reads the record again: with that token it is freed at its revision, never
  by the fence alone. Without it the write may still commit (a statement the client gave up on), so
  its place is taken: a new key is inserted as released, a record at the revision the write was sent
  at is written unchanged, which moves the revision. The tries end with the lease: `heldUntil` was
  counted before the write, so unlike on Redis a late write never gets a new lease. A renewal and a
  release drop the token.
- **Clock.** `open()` calls `need('clock')` of the record store, since a collection without a TTL
  or claims is not checked for it by the layer. The clock per adapter:

  | Record store                          | Clock                                                                          |
  | ------------------------------------- | ------------------------------------------------------------------------------ |
  | PostgreSQL, MySQL, SQL Server, Oracle | native: the database's                                                         |
  | MongoDB, Couchbase, Cosmos DB         | native: `hello.localTime`, `NOW_MILLIS()`, `GetCurrentTimestamp()`             |
  | Firestore                             | fallback: the server time of a write                                           |
  | DynamoDB                              | fallback: the process clock; the pods need NTP and leases longer than the skew |
  | ClickHouse                            | none: `open()` stops with `leyyo.record.store.no-capability`                   |

  This ends the document store's own exception: it had no clock to read and watched how long a
  version stayed unchanged on the watching pod's monotonic clock, so a dead holder's key waited up
  to two leases. On the records a key is free once its lease passed by the store's clock.

- **Clock offset.** The store reads the record store's clock at most every `clockRefreshMs` (10 s)
  and counts on from it with the process's monotonic clock (since 2026-12-25; before, the offset
  was added to `Date.now()`, and a step of the wall clock inside the window shortened or stole
  leases). When the wall clock and the monotonic one drift apart by more than 500 ms (a step, a
  suspended machine) the store's clock is read again at once. The collection's own offset is off
  (`clockRefreshMs: 0` on it). `clockRefreshMs: 0` reads the store's clock on every call.

## 6. The Redis store

`SET NX PX` in a script, with a fence above the last fence of the key and above the server's
`TIME` in microseconds (exact in a Lua double until the year 2255). Renew and release are scripts
that check the fence. The lock key, the fence key and the token key share a hash tag, so a cluster
keeps them in one slot (a key that begins with `}` is encoded, or the tag would be empty); the fence key lives a day, the token key as long as the first lease.

An acquire whose answer never came may hold the lock, and its fence is not known. So each acquire
sends a token of its own, kept with the fence (`lock:{<key>}:token`): the store takes such an
acquire back by its token, and an acquire the client resends after a reconnect (ioredis does) finds
its own lock. An error Redis answered, or a script that was never sent, took nothing.

The lease starts when Redis runs the acquire, which after an outage may be long after it was sent.
So while Redis is away the take-back has no end of its own: it goes on until Redis answered it once
or the connection is closed (`TakeBacks`). Each is tried at once, outside the loop, so one on a
healthy shard never waits for those of a dead one. Those that failed share one loop per store, 16
tries per wait (250 ms up to 2 s); one that fails again goes to the end, so entries queued behind
those of a dead shard wait for their turn. At most 64 first tries run at once; more go to the loop.
Error replies (no permission) say that Redis is there, so a lease after the first of a row of them
the tries end; a try without any answer starts that over. At most 10,000 are
kept; dropping the oldest is logged once per outage (2026-12-25).

An answered take-back is final only because it marks the acquire (`…:taken-back:<token>`, 10
minutes), and an acquire that finds its mark takes nothing. A single ioredis connection sends what it
kept in order, but `Cluster` does not: when a node is lost, each command is sent again after
100 ms and a refresh of the slots to a random node, and a `MOVED` takes one longer than another. In
a probe with a failover (three stand-in nodes, 60 acquires) the take-back ran first for about two
thirds of them, and those locks stayed for a whole lease (2026-12-25). The mark also covers a client
that `CacheRedis` replaced and whose old socket Redis reads late. An error reply of one node may end
the tries while the acquire is still kept for another (at most 16 tries of the client, seconds): its
lock then ends with its lease. The script frees first and marks after, as a full Redis
(`noeviction`) refuses a `SET` unless the script freed something before it.

A Redis of the cache runs without disk (`g:cas.1.3`): a restart loses every lock. That is safe for
a lock, unlike for data: the key is only freed early, the next holder's fence counts the server's
time and is above the lost holder's, and the lost holder fails at its next renewal. It is not safe
when the server's clock goes back across a restart; such locks belong in the records store.

## 7. Not done

- Metrics (`lock_acquired_total` by result, hold time) and hooks: none yet.
- The records store's tests run the shared suite on the memory record store, PostgreSQL, MySQL,
  SQL Server, Oracle, MongoDB and Couchbase (`workspaces/records/test/servers.test.ts`, each
  server when its keys are set); Cosmos DB, Firestore, DynamoDB and SQLite give the same calls
  through their record adapters, not run here.
- Redis Cluster: mapped, not run.
- A one-time migration from the old `lock_leases` table or collection: none; it existed only since
  the morning of the same day, unreleased beyond Verdaccio.

## 8. Why the SQL and document stores went

`@leyyo/lock-sql` and `@leyyo/lock-document` were two drivers of the same lease, one per kind of
database, each with its own clock rule (the database's in a statement, or a watched version on the
pod's monotonic clock), and the SQL one with a dialect per database. The record layer gives both
in one: writes by revision on every record store, the store's clock where the adapter has one.
They were on Verdaccio as 0.1.0 only, released the same day, and no other repository used them, so
they were deleted rather than deprecated; their tests lock-t28 to lock-t34 went with them (the
shared suite and lock-t40 to lock-t45 cover the records store). A separate workspace
(`@leyyo/lock-records`) instead of a store inside `@leyyo/lock` keeps the base free of
`@leyyo/entity`, as `@leyyo/lock-cache` keeps it free of Redis.
