import { Injectable, OnReady, OnShutdown, OnVerify } from '@leyyo/core';
import { locks } from './locks.ts';

/**
 * Puts locks into the lifecycle: the store opens when the application gets ready (its table or
 * collection made first where `LOCK_SCHEMA_ON_START` or `SCHEMA_ON_START` says so), and the
 * renewal loops stop at shutdown, so the leases still held end by themselves. A store attached
 * after `start` ran (inside a ready hook that runs after it, or while the application runs) is
 * opened as it is attached, the same way. Without a store it does nothing.
 */
@Injectable()
export class LockHost {
  /** Opens the store. */
  @OnReady()
  async start(): Promise<void> {
    await locks.start();
  }

  /**
   * Waits for the stores attached after `start`, whose open began as they were attached: one that
   * cannot open stops the start here, as in `start`.
   */
  @OnVerify()
  async startLate(): Promise<void> {
    await locks.startLate();
  }

  /** Stops the renewal loops. */
  @OnShutdown()
  stop(): void {
    locks.stop();
  }
}
