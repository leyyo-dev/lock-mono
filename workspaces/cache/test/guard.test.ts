import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/lock-cache', () => import('@leyyo/lock-cache'));
