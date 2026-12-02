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

       ░██                                                                   ░██
       ░██                                                                   ░██
 ░████████ ░███████  ░███████ ░██    ░██░█████████████  ░███████ ░████████░████████
░██    ░██░██    ░██░██    ░██░██    ░██░██   ░██   ░██░██    ░██░██    ░██  ░██
░██    ░██░██    ░██░██       ░██    ░██░██   ░██   ░██░█████████░██    ░██  ░██
░██   ░███░██    ░██░██    ░██░██   ░███░██   ░██   ░██░██       ░██    ░██  ░██
 ░█████░██ ░███████  ░███████  ░█████░██░██   ░██   ░██ ░███████ ░██    ░██   ░████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 lock
🟩 document
🟩 database
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental — 0.x, no stability promise yet.

# @leyyo/lock-document

The document store of `@leyyo/lock`: one document per key in the collection `lock_leases` of a
store of `@leyyo/document` (MongoDB and Couchbase tested; Cosmos DB, DynamoDB and Firestore through
the same calls), every write guarded by the CAS of what was read.

```bash
npm install @leyyo/lock @leyyo/lock-document @leyyo/document @leyyo/document-mongodb
```

```ts
import { locks } from '@leyyo/lock';
import { documentLockStore } from '@leyyo/lock-document';

locks.use(documentLockStore('main', { collection: 'lock_leases' }));
```

## How a lease ends without a clock

`@leyyo/document` gives no clock of the server, and the clocks of pods differ, so this store never
compares times written by two pods. A document holds `{ fence, isHeld, leaseMs }`; every write
(acquire, renew, release) gives it a new CAS. A pod that finds a key held notes that version and
the time on its own monotonic clock; when the same version is still there a whole lease later, the
holder stopped renewing and the pod takes the key, guarded by the CAS. This is the way of the
DynamoDB Lock Client.

- A live holder renews every third of its lease (`keepAlive`), so its version never stays a lease.
- A lock whose holder died is taken at most two leases after its last renewal: one lease until the
  version could have ended, one lease of watching by the next pod.
- Only how fast the clocks of two pods run matters, never what time they show.

Options: `collection` (`lock_leases`), `shouldCreateCollections` (makes the collection when the
store opens; else the schema step `lock`), `clock` (`fakeLockClock()` in a test). Developer
errors: `leyyo.lock.document.not-found`, `leyyo.lock.document.wrong-kind`,
`leyyo.lock.document.no-cas`, `leyyo.lock.document.not-open`.

## Tests

The shared suite runs on the memory store of `@leyyo/document` always, and on MongoDB and Couchbase
when `DOCUMENT_MONGODB_URL` / `DOCUMENT_COUCHBASE_URL` are set (`ly-mongo`, `ly-couchbase`).
