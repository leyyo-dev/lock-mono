import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** The exception that lets a memory lock store run outside `development` and `test` (`LOCK_MEMORY_*`). */
@Config(FQN, { prefix: 'LOCK_MEMORY', onDemand: true })
export class LockMemoryConfig {
  /**
   * `LOCK_MEMORY_REASON`: why a memory lock store is fine in this environment (one pod, a demo, a
   * preview deploy). A memory store holds the locks of one process, so pods never exclude each
   * other; without a reason it is refused outside `development` and `test`.
   */
  @Field('string | undefined')
  reason?: string;
}
