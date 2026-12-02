import { container, DeveloperError, Token } from '@leyyo/core';
import {
  DocumentBase,
  DocumentChangedError,
  DocumentExistsError,
  DocumentMissingError,
  documents,
  type DocumentCollection,
  type DocumentRecord,
} from '@leyyo/document';
import type { LockClock, LockStore } from '@leyyo/lock';

/** Options of `documentLockStore`. */
export interface DocumentLockStoreOptions {
  /** The collection of the locks; `lock_leases` by default. */
  readonly collection?: string;
  /**
   * Creates the collection whenever the store opens (`ensureCollection`). Without it the schema
   * step `lock` of `@leyyo/core` makes it (`leyyo run core.schema`, or at the start where
   * `schemaSteps.isOnStart` says so).
   */
  readonly shouldCreateCollections?: boolean;
  /**
   * The clock that measures how long a version of a lock stayed unchanged: the monotonic clock of
   * the process by default, `fakeLockClock()` of `@leyyo/lock-testing` in a test.
   */
  readonly clock?: LockClock;
}

/** A document store, given by its name in `documents`, a DI token or the object itself (`prv.6.3`). */
export type DocumentRef = string | Token<DocumentBase> | DocumentBase;

/** A lock as a document: its last fence, whether a lease holds it, and how long that lease is. */
interface LockDocument {
  readonly fence: number;
  readonly isHeld: boolean;
  readonly leaseMs: number;
}

/** A version of a lock (by its CAS) and when this store first saw it, by its clock. */
interface Sighting {
  readonly cas: string;
  readonly at: number;
}

/** How often a change that lost a race (a changed CAS) reads the lock again. */
const TRIES = 3;

const monotonic: LockClock = { now: () => performance.now() };

/** Whether the value is a document store; narrows to `DocumentBase` with its unknown parameters. */
const isDocumentStore = (value: unknown): value is DocumentBase => value instanceof DocumentBase;

/** Whether the error is a lost race of a guarded write. */
const isRace = (e: unknown): boolean =>
  e instanceof DocumentChangedError || e instanceof DocumentMissingError;

/**
 * The store of locks on a store of `@leyyo/document` (Couchbase, MongoDB, Cosmos DB, DynamoDB,
 * Firestore): one document per key, written only guarded by its CAS, so of many writers one wins.
 *
 * A document store has no clock a client can read through `@leyyo/document`, so this store never
 * compares the clocks of pods. A lease ends when its document stayed unchanged for the lease since
 * this store first saw that version, measured by the monotonic clock of this process (the way of
 * the DynamoDB Lock Client): a holder renews by writing, which makes a new version. A lock whose
 * holder died is taken after one lease of watching, so at most two leases after its last renewal.
 */
class DocumentLockStore implements LockStore {
  private readonly _ref: DocumentRef;
  private readonly _collectionName: string;
  private readonly _shouldCreate: boolean;
  private readonly _clock: LockClock;
  private _collection: DocumentCollection | undefined;
  /** The version of each lock held by another holder, as first seen. */
  private readonly _sightings = new Map<string, Sighting>();
  /** The leases this store gave or renewed: until when they hold, by its clock. */
  private readonly _leases = new Map<string, { readonly fence: number; readonly until: number }>();

  constructor(ref: DocumentRef, options: DocumentLockStoreOptions) {
    this._ref = ref;
    this._collectionName = options.collection ?? 'lock_leases';
    this._shouldCreate = options.shouldCreateCollections ?? false;
    this._clock = options.clock ?? monotonic;
  }

  get name(): string {
    const store = this._collection?.store;
    return `document:${store?.name ?? (typeof this._ref === 'string' ? this._ref : '?')}`;
  }

  /**
   * Resolves the store and, with `shouldCreateCollections`, creates the collection.
   * @throws {DeveloperError} `leyyo.lock.document.not-found`, `leyyo.lock.document.wrong-kind`.
   */
  async open(): Promise<void> {
    const collection = this._resolve().collection(this._collectionName);
    if (this._shouldCreate) {
      await collection.ensureCollection();
    }
    this._collection = collection;
  }

  planSchema(): Promise<readonly string[]> {
    return Promise.resolve([`collection ${this._collectionName}`]);
  }

  async applySchema(): Promise<void> {
    await this._resolve().collection(this._collectionName).ensureCollection();
  }

  async acquire(key: string, leaseMs: number): Promise<number | undefined> {
    const collection = this._ready();
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const sentAt = this._clock.now();
      const found = await collection.get(key);
      if (found === undefined) {
        try {
          await collection.insert(key, { fence: 1, isHeld: true, leaseMs });
        } catch (e) {
          if (e instanceof DocumentExistsError) {
            continue;
          }
          throw e;
        }
        return this._took(key, 1, sentAt, leaseMs);
      }
      const lock = this._lockOf(found);
      if (lock.isHeld && !this._hasEnded(key, found, lock)) {
        return undefined;
      }
      const fence = lock.fence + 1;
      try {
        await collection.replace(
          key,
          { fence, isHeld: true, leaseMs },
          { cas: this._casOf(found) },
        );
      } catch (e) {
        if (isRace(e)) {
          continue;
        }
        throw e;
      }
      return this._took(key, fence, sentAt, leaseMs);
    }
    return undefined;
  }

  async renew(key: string, fence: number, leaseMs: number): Promise<boolean> {
    const own = this._leases.get(key);
    if (own?.fence === fence && this._clock.now() >= own.until) {
      // The lease this store gave ended by its clock; another store may be taking it now.
      return false;
    }
    const sentAt = await this._change(key, fence, (lock) =>
      lock.isHeld ? { fence, isHeld: true, leaseMs } : undefined,
    );
    if (sentAt === undefined) {
      return false;
    }
    this._leases.set(key, { fence, until: sentAt + leaseMs });
    return true;
  }

  async release(key: string, fence: number): Promise<boolean> {
    const sentAt = await this._change(key, fence, (lock) =>
      lock.isHeld ? { fence, isHeld: false, leaseMs: lock.leaseMs } : 'as-is',
    );
    if (this._leases.get(key)?.fence === fence) {
      this._leases.delete(key);
    }
    return sentAt !== undefined;
  }

  async holder(key: string): Promise<number | undefined> {
    const found = await this._ready().get(key);
    if (found === undefined) {
      return undefined;
    }
    const lock = this._lockOf(found);
    return lock.isHeld && !this._hasEnded(key, found, lock) ? lock.fence : undefined;
  }

  /**
   * Writes the lock of `fence` as `decide` says, guarded by its CAS, reading it again after a
   * lost race: the time the write was sent, or `undefined` when the key is not at `fence` or
   * `decide` refused. `'as-is'` succeeds without a write.
   */
  private async _change(
    key: string,
    fence: number,
    decide: (lock: LockDocument) => LockDocument | 'as-is' | undefined,
  ): Promise<number | undefined> {
    const collection = this._ready();
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const sentAt = this._clock.now();
      const found = await collection.get(key);
      if (found === undefined) {
        return undefined;
      }
      const lock = this._lockOf(found);
      if (lock.fence !== fence) {
        return undefined;
      }
      const next = decide(lock);
      if (next === undefined) {
        return undefined;
      }
      if (next === 'as-is') {
        return sentAt;
      }
      try {
        await collection.replace(key, { ...next }, { cas: this._casOf(found) });
      } catch (e) {
        if (isRace(e)) {
          continue;
        }
        throw e;
      }
      return sentAt;
    }
    return undefined;
  }

  /** Notes a lease this store gave. */
  private _took(key: string, fence: number, sentAt: number, leaseMs: number): number {
    this._sightings.delete(key);
    this._leases.set(key, { fence, until: sentAt + leaseMs });
    return fence;
  }

  /**
   * Whether the lease of a held lock ended: its version stayed unchanged for its lease since this
   * store first saw it, or it is a lease this store gave and its own time passed. A version seen
   * for the first time starts its watch.
   */
  private _hasEnded(key: string, found: DocumentRecord, lock: LockDocument): boolean {
    const now = this._clock.now();
    const own = this._leases.get(key);
    if (own?.fence === lock.fence && now >= own.until) {
      return true;
    }
    const cas = this._casOf(found);
    const seen = this._sightings.get(key);
    if (seen?.cas !== cas) {
      this._sightings.set(key, { cas, at: now });
      return false;
    }
    return now - seen.at >= lock.leaseMs;
  }

  private _lockOf(found: DocumentRecord): LockDocument {
    const value = found.value;
    return {
      fence: Number(value['fence']),
      isHeld: value['isHeld'] === true,
      leaseMs: Number(value['leaseMs']),
    };
  }

  /**
   * The CAS of a read, which guards the next write.
   * @throws {DeveloperError} `leyyo.lock.document.no-cas` for a store that gives none.
   */
  private _casOf(found: DocumentRecord): string {
    if (found.cas === undefined) {
      throw new DeveloperError(
        'leyyo.lock.document.no-cas',
        'The document store gives no CAS, which a lock needs',
        {
          store: this.name,
          hint: 'A lock is taken by a write guarded by the CAS of what was read; without it two pods could both take it.',
          fix: 'Use a document store whose driver gives a CAS (every driver of @leyyo/document does), or @leyyo/lock-sql.',
        },
      );
    }
    return found.cas;
  }

  private _ready(): DocumentCollection {
    if (this._collection === undefined) {
      throw new DeveloperError(
        'leyyo.lock.document.not-open',
        'The document store is used before open()',
        {
          store: this.name,
          hint: 'locks opens its store before the first use; a store used directly must be opened first.',
          fix: 'await store.open() before using it, or give it to locks.use(store).',
        },
      );
    }
    return this._collection;
  }

  /**
   * The document store of the reference.
   * @throws {DeveloperError} `leyyo.lock.document.not-found`, `leyyo.lock.document.wrong-kind`.
   */
  private _resolve(): DocumentBase {
    const ref = this._ref;
    if (typeof ref === 'string') {
      const found = documents.find(ref);
      if (found === undefined) {
        throw new DeveloperError(
          'leyyo.lock.document.not-found',
          `No document store is named "${ref}"; attach it before the application starts`,
          {
            name: ref,
            hint: 'A name is looked up in the pool of document stores (documents) when the store opens.',
            fix: `Create the store with the name "${ref}" (e.g. DocumentMongodb.named('${ref}').configure(...)), or pass the store itself.`,
          },
        );
      }
      return found;
    }
    const value: unknown = ref instanceof Token ? container.get(ref) : ref;
    if (!isDocumentStore(value)) {
      throw new DeveloperError(
        'leyyo.lock.document.wrong-kind',
        'The store takes a document store',
        {
          given: typeof value,
          hint: 'documentLockStore takes a store of @leyyo/document: its name in documents, its token or the object.',
          fix: "documentLockStore('main'), or the store .attach() returned.",
        },
      );
    }
    return value;
  }
}

/**
 * The store of locks on a store of `@leyyo/document`, given by name, token or object (`prv.6.3`):
 * `locks.use(documentLockStore('main', { shouldCreateCollections: true }))`.
 */
export function documentLockStore(
  ref: DocumentRef,
  options: DocumentLockStoreOptions = {},
): LockStore {
  return new DocumentLockStore(ref, options);
}
