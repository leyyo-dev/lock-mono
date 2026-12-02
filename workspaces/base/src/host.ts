import { Injectable, OnReady, OnShutdown } from '@leyyo/core';
import { locks } from './locks.ts';

/**
 * Puts locks into the lifecycle: the store opens when the application gets ready (its table or
 * collection made first where `LOCK_SCHEMA_ON_START` or `SCHEMA_ON_START` says so), and the
 * renewal loops stop at shutdown, so the leases still held end by themselves. Without a store it
 * does nothing.
 */
@Injectable()
export class LockHost {
  /** Opens the store. */
  @OnReady()
  async start(): Promise<void> {
    await locks.start();
  }

  /** Stops the renewal loops. */
  @OnShutdown()
  stop(): void {
    locks.stop();
  }
}
