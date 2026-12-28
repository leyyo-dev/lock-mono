import { packageGuard } from '@leyyo/core';

// Imported first by index.ts: a second copy of the package fails here, before it is used.
packageGuard.register('@leyyo/lock-records', import.meta.url);
