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

                             ░██
                             ░██
 ░███████  ░██████  ░███████ ░████████  ░███████
░██    ░██      ░██░██    ░██░██    ░██░██    ░██
░██        ░███████░██       ░██    ░██░█████████
░██    ░██░██   ░██░██    ░██░██    ░██░██
 ░███████  ░█████░██░███████ ░██    ░██ ░███████
```
<!-- banner:end -->
<!-- prettier-ignore-end -->

🟩 leyyo
🟩 lock
🟩 cache
🟩 redis
🟩 experimental

🟦 typescript

🟥 x-be-component
🟥 x-mr-child

Stability: experimental — 0.x, no stability promise yet.

# @leyyo/lock-cache

The Redis store of `@leyyo/lock`, on a connection of `@leyyo/cache-redis` or
`@leyyo/cache-ioredis` (a single server or a cluster).

```bash
npm install @leyyo/lock @leyyo/lock-cache @leyyo/cache @leyyo/cache-redis
```

```ts
import { locks } from '@leyyo/lock';
import { LockCache } from '@leyyo/lock-cache';

// A name in cache, a DI token or the connection itself; `LockCache.create('jobs')` for a store
// other than `main`, read with `locks.get('jobs')`.
LockCache.create().configure({ cache: 'main' }).attach();
```

## How it works

- **acquire**: a script takes `lock:{<key>}` with `SET NX PX <leaseMs>`, so Redis ends the lease
  by its own clock. The fence is above the last fence of the key (`lock:{<key>}:fence`) and above
  the time of the server in microseconds.
- **renew**: a script that runs `PEXPIRE` only while the key holds the caller's fence.
- **release**: a script that deletes the key only while it holds the caller's fence.
- Both keys carry the same hash tag, so they sit in one slot of a cluster. The prefix of the
  connection comes first.

## A lock is not data

Redis here is a cache: it may run without disk, and a restart or an eviction loses its keys (the
leyyo rule `cas.1.3`). That is safe for a lock, unlike for data: a lock is short-lived, and its
loss only frees the key early. The fence covers that moment: the next holder's fence counts the
time of the server, so it is above the fence of the holder that lost the lock, and a resource that
keeps the highest fence it saw refuses the old holder's writes. The old holder learns it at its
next renewal (`LockLostError`). Locks that must outlive a restart of their store, or a server
whose clock may go back, belong in `@leyyo/lock-records`.

Developer errors: `leyyo.lock.cache.not-found`, `leyyo.lock.cache.wrong-kind`,
`leyyo.lock.cache.unsupported-driver` (memory and Memcached run no scripts),
`leyyo.lock.cache.not-open`.

## Tests

The shared suite runs on Redis when `CACHE_REDIS_URL` / `CACHE_IOREDIS_URL` are set (`ly-redis`
of the leyyo test containers).
