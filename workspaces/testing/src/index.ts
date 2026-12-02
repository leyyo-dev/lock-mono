// The fakes of the lock packages, without Vitest, so a script or an application's test kit can
// take them; the shared store suite, which needs Vitest, is under `@leyyo/lock-testing/suite`.
import './guard.ts';

export { fakeLockClock, type FakeLockClock } from './clock.ts';
export { memoryLockStore, type MemoryLockStoreOptions } from './memory.ts';
