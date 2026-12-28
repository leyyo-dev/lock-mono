// The fakes of the lock packages, without Vitest, so a script or an application's test kit can
// take them; the memory store is `memoryLockStore` of `@leyyo/lock` (`locks.attachMemory()`), and
// the shared store suite, which needs Vitest, is under `@leyyo/lock-testing/suite`.
import './leyyo/guard.ts';

export { fakeLockClock, type FakeLockClock } from './clock.ts';
