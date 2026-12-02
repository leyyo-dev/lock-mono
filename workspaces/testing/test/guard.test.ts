import { guardSuite } from '@leyyo/test/vitest';

guardSuite(1, '@leyyo/lock-testing', () => import('@leyyo/lock-testing'));
