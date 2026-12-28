import { Config, Field } from '@leyyo/core';
import { FQN } from '../leyyo/namespace.ts';

/** Whether the table or collection of locks is made when the application starts (`LOCK_SCHEMA_*`). */
@Config(FQN, { prefix: 'LOCK_SCHEMA', onDemand: true })
export class LockSchemaConfig {
  /**
   * `LOCK_SCHEMA_ON_START`: makes the table or collection of the store at the start, for locks
   * alone; without it `SCHEMA_ON_START` of `@leyyo/core` decides for every package
   * (`schemaSteps.isOnStart`): on by default in `development` and `test`, off in `staging` and
   * `production`, where the deploy step `leyyo run core.schema` makes it (its step `lock`).
   */
  @Field('boolean | undefined')
  onStart?: boolean;
}
