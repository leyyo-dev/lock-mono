import './leyyo/guard.ts';

export { LockMemoryConfig } from './config/lock-memory.config.ts';
export { LockSchemaConfig } from './config/lock-schema.config.ts';
export { LockHost } from './host.ts';
export { LockHeldError } from './lock-held.error.ts';
export { LockLostError } from './lock-lost.error.ts';
export { LockSettings } from './lock.settings.ts';
export {
  LOCK_DEFAULT_NAME,
  locks,
  type AcquireOptions,
  type Lease,
  type LockAttachOptions,
  type LockMemoryOptions,
  type LockOperations,
  type Locks,
  type LockSpace,
  type StopRenewal,
  type WithLockOptions,
} from './locks.ts';
export { memoryLockStore, type MemoryLockStoreOptions } from './memory-store.ts';
export type { LockClock, LockStore } from './store.ts';
