# Use cases

The reasons behind features, written down when they were decided, so the examples, the tutorials
and the getting-started guide (Phase 6 of `common-mono/docs/todo.md`) can tell the story behind
each API. One section per feature: the situation, what NestJS does, what Leyyo offers, what it
brings.

## One holder at a time, and a stale holder cannot write (2026-12-02)

**Situation.** A billing service runs on six pods. One of them at a time relays the outbox to the
ledger, and an `Idempotency-Key` request must run once even when the client sends it to two pods.
Seven leyyo repositories had each written their own lease (claims of delayed jobs, the webhook
sender, flow runs, scheduler runs, migrations, the outbox relay, upload completion), each with its
own clock rule, some with the pod's clock and none with a fence.

**In NestJS.** There is no lock; teams take Redlock or a `SELECT ... FOR UPDATE` by hand. Redlock
gives no fence token, so a holder that paused past its lease (a long garbage collection, a frozen
pod) still writes after the next holder started, and the lease is measured with the clock of
every pod.

**What Leyyo offers.** `@leyyo/lock`: a lease on a key, measured by the clock of the store, with a
fence that rises with every holder, and a renewal loop for long work, on any record store (the
system records of `@leyyo/record`) or Redis.

```ts
LockRecords.create().configure({ store: 'main' }).attach();

await locks.withLock('relay:outbox', async (lease) => {
  for (const batch of await outbox.pending()) {
    if (lease.signal.aborted) return;
    await ledger.append(batch, { fence: lease.fence }); // refuses a lower fence than it saw
  }
});
```

**What it brings.**

- Of many pods that ask at the same moment, one gets the key.
- A holder whose lease ended is refused: its renew and release fail, and its writes carry a fence
  below the new holder's.
- Pods whose clocks differ agree on when a lease ended.
- One store contract and one shared suite instead of seven hand-written leases (lock-2).

**Why it is shaped this way.** A lock alone cannot stop a paused holder from writing: only the
resource can, by the fence. The store's clock, not the pod's, ends a lease, so a pod with a fast
clock never takes a key early. On the system records the store's clock is the record store's own
(the database's, MongoDB's, Couchbase's, ...), so SQL and document databases follow one rule.

**lock-u37** lock-t3, lock-t4, lock-t7, lock-t8, lock-t10, lock-t12, lock-t19, lock-t21, lock-t23, lock-t24
**lock-e38** lock-t7, lock-t41 — a holder that died: the next pod takes its key once the lease passed by the store's clock, on SQL and document databases alike
**lock-d39** lock-t25 — trusting the lock without the fence: work that lost its lock still ran; withLock throws LockLostError, and only a fenced write keeps it from landing
