import { ErrorDef, LockedError } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/** Another holder has the lock of the key, and it did not come free in the time waited for it. */
@ErrorDef(FQN, { message: 'The lock {{key}} is held by another holder' })
export class LockHeldError extends LockedError {}
