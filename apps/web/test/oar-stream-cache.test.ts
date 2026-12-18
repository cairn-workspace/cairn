import type { StreamRecord, StreamViewCheckpoint } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  createStreamCache,
  DEFAULT_MAX_TAIL,
  type StreamCacheIdbDatabase,
  type StreamCacheIdbFactory,
  type StreamCacheIdbOpenRequest,
  type StreamCacheIdbRequest,
  type StreamCacheObjectStore,
  type StreamCacheTransaction,
  STREAM_CACHE_DB_NAME,
  STREAM_CACHE_STORE_NAME,
} from '../src/oar/stream-cache.js';

interface FakeIdbOptions {
  failOpen?: boolean;
  failWrites?: boolean;
}

interface FakeIdb {
  factory: StreamCacheIdbFactory;
  store(dbName: string, storeName: string): Map<string, unknown>;
}

function createFakeIdb(options: FakeIdbOptions = {}): FakeIdb {
  const databases = new Map<string, Map<string, Map<string, unknown>>>();

  const storesOf = (dbName: string) => {
    const existing = databases.get(dbName);
    if (existing !== undefined) return existing;
    const created = new Map<string, Map<string, unknown>>();
    databases.set(dbName, created);
    return created;
  };

  const storeOf = (dbName: string, storeName: string) => {
    const stores = storesOf(dbName);
    const existing = stores.get(storeName);
    if (existing !== undefined) return existing;
    const created = new Map<string, unknown>();
    stores.set(storeName, created);
    return created;
  };

  const transactionFor = (
    map: Map<string, unknown>,
    _mode: 'readonly' | 'readwrite',
  ): StreamCacheTransaction => {
    let pending = 0;
    let settled = false;

    const maybeComplete = () => {
      if (pending !== 0 || !settled) return;
      queueMicrotask(() => transaction.oncomplete?.(new Event('complete')));
    };

    const settledRequest = <T>(read: () => T): StreamCacheIdbRequest<T> => {
      pending += 1;
      const request: StreamCacheIdbRequest<T> = {
        result: undefined as unknown as T,
        error: null,
        onsuccess: null,
        onerror: null,
      };
      queueMicrotask(() => {
        pending -= 1;
        settled = true;
        try {
          request.result = read();
          request.onsuccess?.(new Event('success'));
        } catch (error) {
          request.error = error;
          request.onerror?.(new Event('error'));
          return;
        }
        maybeComplete();
      });
      return request;
    };

    const store: StreamCacheObjectStore = {
      get: (key) => settledRequest(() => map.get(key)),
      getAll: () => settledRequest(() => [...map.values()]),
      put: (value, key) =>
        settledRequest(() => {
          if (options.failWrites === true) throw new Error('QuotaExceededError');
          map.set(key, value);
          return undefined;
        }),
      delete: (key) =>
        settledRequest(() => {
          map.delete(key);
          return undefined;
        }),
    };

    const transaction: StreamCacheTransaction = {
      error: null,
      oncomplete: null,
      onerror: null,
      onabort: null,
      objectStore: () => store,
    };
    return transaction;
  };

  const factory: StreamCacheIdbFactory = {
    open(name) {
      const request: StreamCacheIdbOpenRequest = {
        result: undefined as unknown as StreamCacheIdbDatabase,
        error: null,
        onsuccess: null,
        onerror: null,
        onupgradeneeded: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (options.failOpen === true) {
          request.error = new Error('indexedDB open failed');
          request.onerror?.(new Event('error'));
          return;
        }
        const db: StreamCacheIdbDatabase = {
          objectStoreNames: { contains: (storeName) => storesOf(name).has(storeName) },
          createObjectStore: (storeName) => {
            const map = new Map<string, unknown>();
            storesOf(name).set(storeName, map);
            return transactionFor(map, 'readwrite').objectStore(storeName);
          },
          transaction: (storeName, mode) => transactionFor(storeOf(name, storeName), mode),
          close: () => undefined,
        };
        request.result = db;
        request.onupgradeneeded?.(new Event('upgradeneeded'));
        request.onsuccess?.(new Event('success'));
      });
      return request;
    },
  };

  return { factory, store: (dbName, storeName) => storeOf(dbName, storeName) };
}

function record(globalSeq: number, sessionId = 'session-1'): StreamRecord {
  return {
    sessionId,
    runEpoch: 1,
    oarSeq: globalSeq - 1,
    at: globalSeq * 10,
    globalSeq,
    kind: 'assistant',
    payload: { text: `record ${globalSeq}` },
  };
}

function recordsFrom(start: number, count: number, sessionId = 'session-1'): StreamRecord[] {
  return Array.from({ length: count }, (_, index) => record(start + index, sessionId));
}

function checkpoint(
  sessionId: string,
  globalSeq: number,
  state: unknown = { scrollTop: 0 },
): StreamViewCheckpoint {
  return { sessionId, globalSeq, viewKind: 'worker', state, createdAt: globalSeq * 100 };
}

function seqs(records: readonly StreamRecord[]): number[] {
  return records.map((entry) => entry.globalSeq);
}

describe('createStreamCache with IndexedDB', () => {
  it('round-trips a checkpoint and ordered tail through an injected IDB factory', async () => {
    const fake = createFakeIdb();
    const first = createStreamCache({ idbFactory: fake.factory, now: () => 1_000 });
    await first.save('session-1', {
      checkpoint: checkpoint('session-1', 3),
      records: [record(3), record(1), record(2)],
    });

    const stored = fake.store(STREAM_CACHE_DB_NAME, STREAM_CACHE_STORE_NAME);
    expect(stored.has('session-1')).toBe(true);

    const second = createStreamCache({ idbFactory: fake.factory });
    const loaded = await second.load('session-1');
    expect(loaded).not.toBeNull();
    expect(loaded?.checkpoint).toEqual(checkpoint('session-1', 3));
    expect(seqs(loaded?.records ?? [])).toEqual([1, 2, 3]);
    expect(loaded?.updatedAt).toBe(1_000);
  });

  it('persists the bounded tail and LRU eviction back into IndexedDB', async () => {
    const fake = createFakeIdb();
    const cache = createStreamCache({
      idbFactory: fake.factory,
      maxSessions: 2,
      maxTail: 3,
    });
    const stored = fake.store(STREAM_CACHE_DB_NAME, STREAM_CACHE_STORE_NAME);

    await cache.save('session-a', { records: recordsFrom(1, 2, 'session-a') });
    await cache.save('session-b', { records: recordsFrom(1, 2, 'session-b') });
    await cache.load('session-a');
    await cache.save('session-c', { records: recordsFrom(1, 2, 'session-c') });

    expect(stored.has('session-b')).toBe(false);
    expect(stored.has('session-a')).toBe(true);
    expect(stored.has('session-c')).toBe(true);
  });
});

describe('createStreamCache fallbacks', () => {
  it('works in memory when indexedDB is unavailable', async () => {
    const cache = createStreamCache({ idbFactory: null });
    await cache.save('session-1', { records: recordsFrom(1, 3) });

    const loaded = await cache.load('session-1');
    expect(seqs(loaded?.records ?? [])).toEqual([1, 2, 3]);
  });

  it('works in memory when the IDB factory cannot open', async () => {
    const fake = createFakeIdb({ failOpen: true });
    const cache = createStreamCache({ idbFactory: fake.factory });

    await expect(
      cache.save('session-1', { records: recordsFrom(1, 3) }),
    ).resolves.toMatchObject({ sessionId: 'session-1' });

    const loaded = await cache.load('session-1');
    expect(seqs(loaded?.records ?? [])).toEqual([1, 2, 3]);
  });

  it('degrades to memory when a write fails, and still serves later sessions', async () => {
    const fake = createFakeIdb({ failWrites: true });
    const cache = createStreamCache({ idbFactory: fake.factory });

    await cache.save('session-1', { records: recordsFrom(1, 2) });
    expect(seqs((await cache.load('session-1'))?.records ?? [])).toEqual([1, 2]);

    await cache.save('session-2', { records: recordsFrom(1, 1, 'session-2') });
    expect(seqs((await cache.load('session-2'))?.records ?? [])).toEqual([1]);
  });
});

describe('createStreamCache mergeTail', () => {
  it('keeps globalSeq monotonic and drops duplicates', async () => {
    const fake = createFakeIdb();
    const cache = createStreamCache({ idbFactory: fake.factory });

    await cache.save('session-1', { records: recordsFrom(1, 3) });
    await cache.mergeTail('session-1', [record(2), record(3), record(4), record(5)]);

    const loaded = await cache.load('session-1');
    expect(seqs(loaded?.records ?? [])).toEqual([1, 2, 3, 4, 5]);
  });

  it('trims the default tail to the newest 200 records', async () => {
    const fake = createFakeIdb();
    const cache = createStreamCache({ idbFactory: fake.factory });

    await cache.save('session-1', { records: recordsFrom(1, DEFAULT_MAX_TAIL + 10) });
    const loaded = await cache.load('session-1');

    expect(DEFAULT_MAX_TAIL).toBe(200);
    expect(loaded?.records).toHaveLength(DEFAULT_MAX_TAIL);
    expect(loaded?.records.at(0)?.globalSeq).toBe(11);
    expect(loaded?.records.at(-1)?.globalSeq).toBe(DEFAULT_MAX_TAIL + 10);
  });

  it('supports warm() hydration and synchronous peek()', async () => {
    const fake = createFakeIdb();
    const writer = createStreamCache({ idbFactory: fake.factory });
    await writer.save('session-warm', { records: recordsFrom(1, 25) });

    const reader = createStreamCache({ idbFactory: fake.factory });
    expect(reader.peek?.('session-warm')).toBeNull();
    reader.warm?.();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const peeked = reader.peek?.('session-warm');
    expect(peeked?.records).toHaveLength(25);
    expect(peeked?.records.at(0)?.globalSeq).toBe(1);
    expect(peeked?.records.at(-1)?.globalSeq).toBe(25);
  });

  it('preserves the stored checkpoint when only the tail grows', async () => {
    const fake = createFakeIdb();
    const cache = createStreamCache({ idbFactory: fake.factory });
    const saved = checkpoint('session-1', 10, { visibleMessageId: 'msg-10' });

    await cache.save('session-1', { checkpoint: saved, records: recordsFrom(1, 10) });
    await cache.mergeTail('session-1', recordsFrom(11, 2));

    expect((await cache.load('session-1'))?.checkpoint).toEqual(saved);
  });

  it('keeps the newest checkpoint when saves arrive out of order', async () => {
    const fake = createFakeIdb();
    const cache = createStreamCache({ idbFactory: fake.factory });

    await cache.save('session-1', { checkpoint: checkpoint('session-1', 10) });
    await cache.save('session-1', { checkpoint: checkpoint('session-1', 5) });
    expect((await cache.load('session-1'))?.checkpoint?.globalSeq).toBe(10);

    await cache.save('session-1', { checkpoint: checkpoint('session-1', 12) });
    expect((await cache.load('session-1'))?.checkpoint?.globalSeq).toBe(12);
  });
});

describe('createStreamCache LRU cap', () => {
  it('evicts the least recently used session past the session cap', async () => {
    const fake = createFakeIdb();
    const cache = createStreamCache({ idbFactory: fake.factory, maxSessions: 2 });

    await cache.save('session-a', { records: recordsFrom(1, 1, 'session-a') });
    await cache.save('session-b', { records: recordsFrom(1, 1, 'session-b') });
    await cache.load('session-a');
    await cache.save('session-c', { records: recordsFrom(1, 1, 'session-c') });

    expect(await cache.load('session-b')).toBeNull();
    expect((await cache.load('session-a'))?.sessionId).toBe('session-a');
    expect((await cache.load('session-c'))?.sessionId).toBe('session-c');
  });
});
