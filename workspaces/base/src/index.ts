import './guard.ts';

export { LockSchemaConfig } from './config/lock-schema.config.ts';
export { LockHost } from './host.ts';
export { LockHeldError } from './lock-held.error.ts';
export { LockLostError } from './lock-lost.error.ts';
export { LockSettings } from './lock.settings.ts';
export {
  locks,
  type AcquireOptions,
  type Lease,
  type Locks,
  type StopRenewal,
  type WithLockOptions,
} from './locks.ts';
export type { LockClock, LockStore } from './store.ts';
