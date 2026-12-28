import { Field, Settings } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * The defaults of locks; changeable while the application runs:
 * `{ "leyyo.lock.LockSettings": { "leaseMs": 60000 } }`.
 */
@Settings(FQN)
export class LockSettings {
  /** How long a lease holds when `acquire` is given no `leaseMs`, in milliseconds. */
  @Field('leyyo.core.Integer')
  leaseMs = 30_000;
  /** The wait between two tries of an `acquire` that waits for a held key, in milliseconds. */
  @Field('leyyo.core.Integer')
  retryMs = 100;
  /**
   * How long an acquire without a wait (`tryAcquire`, `waitMs` 0) waits for the answer of the
   * store, its open included, in milliseconds.
   */
  @Field('leyyo.core.Integer')
  acquireTimeoutMs = 10_000;
}
