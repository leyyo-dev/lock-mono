import { ConflictError, ErrorDef } from '@leyyo/core';
import { FQN } from './leyyo/namespace.ts';

/**
 * The lease of the lock ended, or another holder took the key since: the fence {{fence}} holds it
 * no more. Work guarded by the lease must stop; what it writes with the old fence is refused by a
 * resource that checks fences.
 */
@ErrorDef(FQN, { message: 'The lock {{key}} is no longer held by fence {{fence}}' })
export class LockLostError extends ConflictError {}
