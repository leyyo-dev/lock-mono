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

| Workspace             | Package                | Role                                                                                      |
| --------------------- | ---------------------- | ----------------------------------------------------------------------------------------- |
| `workspaces/base`     | `@leyyo/lock`          | `locks` (acquire, renew, release, check, keepAlive, withLock), the store contract, errors |
| `workspaces/testing`  | `@leyyo/lock-testing`  | the memory store and the fake clock; `lockStoreSuite` under `/suite` (Vitest)             |
| `workspaces/sql`      | `@leyyo/lock-sql`      | the table `lock_leases` on a connection of `@leyyo/sql`                                   |
| `workspaces/document` | `@leyyo/lock-document` | the collection `lock_leases` on a store of `@leyyo/document`, by CAS                      |
| `workspaces/cache`    | `@leyyo/lock-cache`    | Redis `SET NX PX` and scripts, on a connection of `@leyyo/cache`                          |

Every package is `experimental` (0.x). The stores follow delayed-mono and scheduler-mono: the
application attaches its connection and names it, `sqlLockStore('billing')`, a name, a token or the
connection itself (`g:prv.6.3`); this repository is no data source area (`dsr` does not apply), so
it has no driver config classes of its own.

## 3. The API

```ts
locks.use(sqlLockStore('main'));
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
  (the SQL row and the document stay with their last fence; Redis counts the server's time). The
  lease exposes it, so the caller hands it to the guarded write and the resource refuses a lower
  one. `renew`, `release` and `check` with an old fence throw `LockLostError`.
- **Errors.** `LockHeldError extends LockedError` (423) when the wait passed; `LockLostError
extends ConflictError` (409) when the lease ended or another holder took the key. One class per
  kind (`err`); the key and the fence are params. Mistakes of the caller are `DeveloperError`s.
- **Release of a lost lock throws.** Work done under the lease may have overlapped with the next
  holder's, and the caller must know; `withLock` keeps the work's own error when the work threw.
- **Keys.** 1 to 191 characters: the primary key of the SQL table, whose index takes 191
  characters of utf8mb4 on MySQL.
- **Settings and config.** `LockSettings.leaseMs` (30 s) and `retryMs` (100 ms), changeable while
  the application runs; `LOCK_SCHEMA_ON_START` (on-demand config) for the schema at start, as
  `DELAYED_SCHEMA_ON_START`.
- **Lifecycle.** `LockHost` opens the store at ready (its schema first where the config says so)
  and stops the renewal loops at shutdown; leases still held then end by themselves. The schema
  step `lock` of `leyyo run core.schema` makes the table or collection.

## 4. Clocks

A lease is measured by the clock of the store, never by the pod's: two pods whose clocks differ by
a minute still agree on when a lease ended.

| Store    | Clock                                                                                                          |
| -------- | -------------------------------------------------------------------------------------------------------------- |
| SQL      | the database's: `clock_timestamp()`, `julianday('now')`, `UTC_TIMESTAMP(6)`, in epoch ms, inside the statement |
| Redis    | `PX` of the key; the fence also counts `TIME`                                                                  |
| Document | none to read: a version unchanged for a lease on the watching pod's monotonic clock (section 5)                |
| Memory   | `Date.now`, or a fake clock                                                                                    |

On top, `locks` counts each lease on the process's monotonic clock from the moment it sent the
acquire or the renewal, and refuses `renew` and `check` once that passed without asking the store:
the store's lease starts later, so the holder always gives up first.

## 5. The document store

`@leyyo/document` has no server clock, and comparing times written by two pods would bring back
the skew the rule forbids. So the store watches versions: a document `{ fence, isHeld, leaseMs }`
gets a new CAS on every write; a pod that finds it held notes the CAS and the time on its own
monotonic clock, and takes the key, guarded by the CAS, when the same version is still there a
lease later (the DynamoDB Lock Client's way). A live holder renews every third of its lease, so its
version never stands for a lease; a dead holder's key is taken at most two leases after its last
renewal. Only the rate of the clocks matters.

## 6. The Redis store

`SET NX PX` in a script, with a fence above the last fence of the key and above the server's
`TIME` in microseconds (exact in a Lua double until the year 2255). Renew and release are scripts
that check the fence. The lock key and the fence key share a hash tag, so a cluster keeps them in
one slot; the fence key lives a day.

A Redis of the cache runs without disk (`g:cas.1.3`): a restart loses every lock. That is safe for
a lock, unlike for data: the key is only freed early, the next holder's fence counts the server's
time and is above the lost holder's, and the lost holder fails at its next renewal. It is not safe
when the server's clock goes back across a restart; such locks belong in the SQL store.

## 7. Not done

- Metrics (`lock_acquired_total` by result, hold time) and hooks: none yet.
- SQL Server, Oracle and Spanner dialects: not written (delayed-mono has them).
- Cosmos DB, DynamoDB, Firestore: the document store uses only `get`, `insert`, `replace` with
  CAS, which they have; not run.
- Redis Cluster, CockroachDB, YugabyteDB and TiDB: mapped, not run.
