import type { StreamRecord, StreamViewCheckpoint } from '@cairn/shared';
import { mergeStreamRecords } from './stream-model.js';

export const STREAM_CACHE_DB_NAME = 'cairn-oar-stream-cache';
export const STREAM_CACHE_STORE_NAME = 'snapshots';
export const DEFAULT_MAX_TAIL = 200;
export const DEFAULT_MAX_SESSIONS = 24;

/**
 * Structural subset of the IndexedDB API. The browser implementation is
 * assignable to these interfaces, and tests can supply a fake factory without
 * pulling in a full IndexedDB shim.
 */
export interface StreamCacheIdbRequest<T> {
  result: T;
  error: unknown;
  onsuccess: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
}

export interface StreamCacheIdbOpenRequest extends StreamCacheIdbRequest<StreamCacheIdbDatabase> {
  onupgradeneeded: ((event: Event) => void) | null;
  onblocked?: ((event: Event) => void) | null;
}

export interface StreamCacheObjectStore {
  get(key: string): StreamCacheIdbRequest<unknown>;
  getAll(): StreamCacheIdbRequest<unknown[]>;
  put(value: unknown, key: string): StreamCacheIdbRequest<unknown>;
  delete(key: string): StreamCacheIdbRequest<unknown>;
}

export interface StreamCacheTransaction {
  objectStore(name: string): StreamCacheObjectStore;
  error: unknown;
  oncomplete: ((event: Event) => void) | null;
  onerror: ((event: Event) => void) | null;
  onabort: ((event: Event) => void) | null;
}

export interface StreamCacheIdbDatabase {
  objectStoreNames: { contains(name: string): boolean };
  createObjectStore(name: string): StreamCacheObjectStore;
  transaction(name: string, mode: 'readonly' | 'readwrite'): StreamCacheTransaction;
  close(): void;
}

export interface StreamCacheIdbFactory {
  open(name: string, version?: number): StreamCacheIdbOpenRequest;
}

export interface StreamCacheSnapshot {
  sessionId: string;
  checkpoint: StreamViewCheckpoint | null;
  records: StreamRecord[];
  updatedAt: number;
}

export interface StreamCacheSaveInput {
  checkpoint?: StreamViewCheckpoint | null;
  records?: readonly StreamRecord[];
  now?: number;
}

export interface StreamCache {
  peek?(sessionId: string): StreamCacheSnapshot | null;
  warm?(): void;
  load(sessionId: string): Promise<StreamCacheSnapshot | null>;
  save(sessionId: string, input?: StreamCacheSaveInput): Promise<StreamCacheSnapshot | null>;
  mergeTail(
    sessionId: string,
    records: readonly StreamRecord[],
  ): Promise<StreamCacheSnapshot | null>;
  remove(sessionId: string): Promise<void>;
}

export interface StreamCacheOptions {
  /** `undefined` uses `globalThis.indexedDB`; `null` forces the in-memory fallback. */
  idbFactory?: StreamCacheIdbFactory | null;
  dbName?: string;
  storeName?: string;
  maxTail?: number;
  maxSessions?: number;
  now?: () => number;
}

interface SnapshotBackend {
  readAll(): Promise<unknown[]>;
  write(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  close(): void;
}

function defaultIdbFactory(): StreamCacheIdbFactory | null {
  const candidate = (globalThis as { indexedDB?: unknown }).indexedDB;
  if (candidate === null || candidate === undefined) return null;
  // The browser IDBFactory satisfies the structural subset above.
  return candidate as StreamCacheIdbFactory;
}

function requestValue<T>(request: StreamCacheIdbRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('indexedDB request failed'));
  });
}

function transactionDone(transaction: StreamCacheTransaction): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () =>
      reject(transaction.error ?? new Error('indexedDB transaction failed'));
    transaction.onabort = () =>
      reject(transaction.error ?? new Error('indexedDB transaction aborted'));
  });
}

function createIdbBackend(
  factory: StreamCacheIdbFactory,
  dbName: string,
  storeName: string,
): SnapshotBackend {
  let opened: Promise<StreamCacheIdbDatabase> | null = null;

  const database = (): Promise<StreamCacheIdbDatabase> => {
    if (opened !== null) return opened;
    const pending = new Promise<StreamCacheIdbDatabase>((resolve, reject) => {
      let request: StreamCacheIdbOpenRequest;
      try {
        request = factory.open(dbName, 1);
      } catch (error) {
        reject(error);
        return;
      }
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(storeName)) db.createObjectStore(storeName);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error('indexedDB open failed'));
      request.onblocked = () => reject(new Error('indexedDB open blocked'));
    });
    pending.catch(() => {
      if (opened === pending) opened = null;
    });
    opened = pending;
    return pending;
  };

  const withStore = async <T>(
    mode: 'readonly' | 'readwrite',
    run: (store: StreamCacheObjectStore) => Promise<T>,
  ): Promise<T> => {
    const db = await database();
    const transaction = db.transaction(storeName, mode);
    const done = transactionDone(transaction);
    done.catch(() => undefined);
    const result = await run(transaction.objectStore(storeName));
    await done;
    return result;
  };

  return {
    readAll: () => withStore('readonly', (store) => requestValue(store.getAll())),
    write: (key, value) =>
      withStore('readwrite', (store) => requestValue(store.put(value, key)).then(() => undefined)),
    delete: (key) =>
      withStore('readwrite', (store) => requestValue(store.delete(key)).then(() => undefined)),
    close: () => {
      if (opened === null) return;
      opened.then(
        (db) => db.close(),
        () => undefined,
      );
      opened = null;
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

function isRecordLike(value: unknown): value is StreamRecord {
  if (!isObject(value)) return false;
  return (
    typeof value.sessionId === 'string' &&
    value.sessionId !== '' &&
    typeof value.kind === 'string' &&
    isPositiveInteger(value.globalSeq) &&
    typeof value.runEpoch === 'number' &&
    Number.isInteger(value.runEpoch) &&
    typeof value.oarSeq === 'number' &&
    Number.isInteger(value.oarSeq) &&
    typeof value.at === 'number' &&
    Number.isFinite(value.at)
  );
}

function isCheckpointLike(value: unknown, sessionId: string): value is StreamViewCheckpoint {
  if (!isObject(value)) return false;
  return (
    value.sessionId === sessionId &&
    isPositiveInteger(value.globalSeq) &&
    (value.viewKind === 'coordinator' || value.viewKind === 'worker') &&
    typeof value.createdAt === 'number' &&
    Number.isFinite(value.createdAt)
  );
}

function clampCount(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.floor(value));
}

function tailOf(records: readonly StreamRecord[], maxTail: number): StreamRecord[] {
  const merged = mergeStreamRecords([], records);
  if (maxTail <= 0) return [];
  return merged.slice(Math.max(0, merged.length - maxTail));
}

function sanitizeSnapshot(value: unknown, maxTail: number): StreamCacheSnapshot | null {
  if (!isObject(value) || typeof value.sessionId !== 'string' || value.sessionId === '') {
    return null;
  }
  const sessionId = value.sessionId;
  const records = Array.isArray(value.records)
    ? tailOf(value.records.filter(isRecordLike), maxTail)
    : [];
  const checkpoint = isCheckpointLike(value.checkpoint, sessionId) ? value.checkpoint : null;
  const updatedAt =
    typeof value.updatedAt === 'number' && Number.isFinite(value.updatedAt) ? value.updatedAt : 0;
  return { sessionId, checkpoint, records, updatedAt };
}

/** Keeps the checkpoint with the highest `globalSeq`; ties prefer the incoming one. */
function latestCheckpoint(
  existing: StreamViewCheckpoint | null,
  incoming: StreamViewCheckpoint | null,
): StreamViewCheckpoint | null {
  if (existing === null) return incoming;
  if (incoming === null) return existing;
  if (existing.globalSeq !== incoming.globalSeq) {
    return incoming.globalSeq > existing.globalSeq ? incoming : existing;
  }
  return incoming.createdAt >= existing.createdAt ? incoming : existing;
}

function snapshotCopy(snapshot: StreamCacheSnapshot): StreamCacheSnapshot {
  return {
    sessionId: snapshot.sessionId,
    checkpoint: snapshot.checkpoint,
    records: [...snapshot.records],
    updatedAt: snapshot.updatedAt,
  };
}

/**
 * Per-session IndexedDB snapshot cache: latest checkpoint plus a bounded tail of
 * `StreamRecord`s, with an in-memory LRU fallback when IndexedDB is unavailable,
 * blocked, or over quota.
 */
export function createStreamCache(options: StreamCacheOptions = {}): StreamCache {
  const maxTail = clampCount(options.maxTail, DEFAULT_MAX_TAIL, 0);
  const maxSessions = clampCount(options.maxSessions, DEFAULT_MAX_SESSIONS, 1);
  const now = options.now ?? Date.now;
  const dbName = options.dbName ?? STREAM_CACHE_DB_NAME;
  const storeName = options.storeName ?? STREAM_CACHE_STORE_NAME;
  const factory = options.idbFactory === undefined ? defaultIdbFactory() : options.idbFactory;
  const backend = factory === null ? null : createIdbBackend(factory, dbName, storeName);

  const memory = new Map<string, StreamCacheSnapshot>();
  let useIdb = backend !== null;
  let ready: Promise<void> | null = null;

  const degrade = (error: unknown) => {
    if (!useIdb) return;
    useIdb = false;
    console.debug('cairn: recoverable operation failed', error);
    backend?.close();
  };

  const enforceSessionCap = async (): Promise<void> => {
    while (memory.size > maxSessions) {
      const oldest = memory.keys().next().value;
      if (oldest === undefined) return;
      memory.delete(oldest);
      if (!useIdb || backend === null) continue;
      try {
        await backend.delete(oldest);
      } catch (error) {
        degrade(error);
      }
    }
  };

  const ensureReady = (): Promise<void> => {
    if (!useIdb || backend === null) return Promise.resolve();
    if (ready !== null) return ready;
    ready = (async () => {
      try {
        const rows = await backend.readAll();
        for (const row of rows) {
          const snapshot = sanitizeSnapshot(row, maxTail);
          if (snapshot !== null) memory.set(snapshot.sessionId, snapshot);
        }
        const ordered = [...memory.entries()].sort(
          (a, b) => a[1].updatedAt - b[1].updatedAt || a[0].localeCompare(b[0]),
        );
        memory.clear();
        for (const [sessionId, snapshot] of ordered) memory.set(sessionId, snapshot);
        await enforceSessionCap();
      } catch (error) {
        degrade(error);
      }
    })();
    return ready;
  };

  const touch = (sessionId: string, snapshot: StreamCacheSnapshot) => {
    memory.delete(sessionId);
    memory.set(sessionId, snapshot);
  };

  const save = async (
    sessionId: string,
    input: StreamCacheSaveInput = {},
  ): Promise<StreamCacheSnapshot | null> => {
    await ensureReady();
    const existing = memory.get(sessionId);
    const records = tailOf(
      mergeStreamRecords(existing?.records ?? [], input.records ?? []),
      maxTail,
    );
    const snapshot: StreamCacheSnapshot = {
      sessionId,
      checkpoint: latestCheckpoint(existing?.checkpoint ?? null, input.checkpoint ?? null),
      records,
      updatedAt: typeof input.now === 'number' && Number.isFinite(input.now) ? input.now : now(),
    };
    touch(sessionId, snapshot);
    if (useIdb && backend !== null) {
      try {
        await backend.write(sessionId, snapshot);
      } catch (error) {
        degrade(error);
      }
    }
    await enforceSessionCap();
    return snapshotCopy(snapshot);
  };

  return {
    peek(sessionId) {
      const snapshot = memory.get(sessionId);
      if (snapshot === undefined) return null;
      touch(sessionId, snapshot);
      return snapshotCopy(snapshot);
    },

    warm() {
      void ensureReady();
    },

    async load(sessionId) {
      await ensureReady();
      const snapshot = memory.get(sessionId);
      if (snapshot === undefined) return null;
      touch(sessionId, snapshot);
      return snapshotCopy(snapshot);
    },

    save,

    async mergeTail(sessionId, records) {
      return save(sessionId, { records });
    },

    async remove(sessionId) {
      await ensureReady();
      memory.delete(sessionId);
      if (!useIdb || backend === null) return;
      try {
        await backend.delete(sessionId);
      } catch (error) {
        degrade(error);
      }
    },
  };
}

let defaultSharedStreamCache: StreamCache | null = null;

export function sharedStreamCache(): StreamCache {
  defaultSharedStreamCache ??= createStreamCache();
  return defaultSharedStreamCache;
}
