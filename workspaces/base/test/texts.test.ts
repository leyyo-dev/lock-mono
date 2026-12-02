import { describe, test } from 'vitest';
import { testMatch } from '@leyyo/core/testing';
import en from '../src/assets/i18n/en.json' with { type: 'json' };

// Every exported error class has an en text (the leyyo `txt` rule).
const texts = en as Record<string, Record<string, string> | undefined>;

describe('en texts', () => {
  test('[lock-t26] every error class has a text', () => {
    testMatch.same(Object.keys(texts['leyyo.lock.error'] ?? {}).sort(), [
      'LockHeldError',
      'LockLostError',
    ]);
  });
});
