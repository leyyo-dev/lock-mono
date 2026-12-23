import { afterEach, beforeEach, describe, test } from 'vitest';
import { strict as assert } from 'node:assert';
import {
  type BaseError,
  config,
  Injectable,
  logger,
  OnReady,
  ServiceUnavailableError,
  testResets,
} from '@leyyo/core';
import { testMatch, testTool } from '@leyyo/core/testing';
import { LockHost, locks, type LockStore, memoryLockStore } from '@leyyo/lock';

beforeEach(() => {
  config.load({ sources: [testTool.source()] });
});

afterEach(async () => {
  await testResets.$testRun();
  config.$testReset();
});

/** A store with a table on the memory one: what the start called, and a failure to open with. */
interface TableStore {
  readonly store: LockStore;
  readonly calls: string[];
  failure: Error | undefined;
  gate: Promise<void> | undefined;
}

function tableStore(): TableStore {
  const store = memoryLockStore();
  const open = store.open.bind(store);
  const made: TableStore = { store, calls: [], failure: undefined, gate: undefined };
  store.applySchema = async () => {
    made.calls.push('applySchema');
    await made.gate;
  };
  store.open = async () => {
    made.calls.push('open');
    if (made.failure !== undefined) {
      throw made.failure;
    }
    await open();
  };
  return made;
}

/** What the application does in a ready hook that runs after the host's. */
const steps: { ready: () => void | Promise<void> } = { ready: () => undefined };

@Injectable()
class AppSetup {
  @OnReady()
  async ready(): Promise<void> {
    await steps.ready();
  }
}

describe('lock stores attached after the start (record-39)', () => {
  test('[lock-t78] a store attached while the application runs is opened as it is attached, its table made first as at the start; a lock taken meanwhile waits for that one open', async () => {
    const early = tableStore();
    locks.attach('early', early.store);
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([LockHost, AppSetup]);
    await lifecycle.start();
    try {
      const late = tableStore();
      let release = (): void => undefined;
      late.gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const space = locks.attach('late', late.store);
      // Taken while the table is being made: it waits, and never opens before the table.
      const taking = space.acquire('a', { leaseMs: 1000 });
      await testTool.flush();
      assert.deepEqual(late.calls, ['applySchema']);
      release();
      await space.release(await taking);
      assert.deepEqual(early.calls, ['applySchema', 'open']);
      assert.deepEqual(late.calls, ['applySchema', 'open']);
    } finally {
      await lifecycle.stop();
    }
  });

  test('[lock-t79] a store attached in a ready hook after the host is opened inside the start; one that cannot open fails the start', async () => {
    const late = tableStore();
    steps.ready = () => {
      locks.attach('late', late.store);
    };
    const lifecycle = testTool.lifecycle([LockHost, AppSetup]);
    await lifecycle.start();
    try {
      assert.deepEqual(late.calls, ['applySchema', 'open']);
    } finally {
      await lifecycle.stop();
    }
    await testResets.$testRun();
    const down = tableStore();
    down.failure = new ServiceUnavailableError({ store: 'late' });
    steps.ready = () => {
      locks.attach('late', down.store);
    };
    const failing = testTool.lifecycle([LockHost, AppSetup]);
    const error = (await testTool.rejectionOf(failing.start())) as BaseError;
    testMatch.like(error.params, { stage: 'verify', target: 'LockHost', member: 'startLate' });
    assert.ok(error.$causes[0] instanceof ServiceUnavailableError, String(error.$causes[0]));
  });

  test('[lock-t80] a store attached while the application runs that cannot open is logged as an error, never thrown into the attach, and its next lock opens it', async () => {
    steps.ready = () => undefined;
    const lifecycle = testTool.lifecycle([LockHost, AppSetup]);
    await lifecycle.start();
    const lines = logger.$testCapture();
    try {
      const late = tableStore();
      late.failure = new ServiceUnavailableError({ store: 'late' });
      const space = locks.attach('late', late.store);
      await testTool.until(() =>
        lines.some((l) => l.message === 'a lock store attached after the start failed to open'),
      );
      late.failure = undefined;
      await space.release(await space.acquire('a', { leaseMs: 1000 }));
      assert.deepEqual(late.calls, ['applySchema', 'open', 'open']);
    } finally {
      await lifecycle.stop();
    }
  });
});
