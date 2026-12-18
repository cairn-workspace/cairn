import type { StreamRecord, StreamSummary } from '@cairn/shared';
import type { OarStreamDisplayItem } from './stream-model.js';

export interface WorkerSessionMemorySnapshot {
  sessionId: string;
  records: readonly StreamRecord[];
  items: readonly OarStreamDisplayItem[];
  afterSeq: number;
  hasOlder: boolean;
  olderLoaded: boolean;
  summary: StreamSummary | null;
  updatedAt: number;
}

export interface WorkerSessionMemoryStoreOptions {
  maxSessions?: number;
  maxTotalRecords?: number;
  now?: () => number;
}

export interface WorkerSessionMemoryStore {
  peek: (sessionId: string) => WorkerSessionMemorySnapshot | null;
  save: (snapshot: WorkerSessionMemorySnapshot) => WorkerSessionMemorySnapshot;
  delete: (sessionId: string) => void;
  clear: () => void;
  size: () => number;
}

export const DEFAULT_MEMORY_MAX_SESSIONS = 16;
export const DEFAULT_MEMORY_MAX_TOTAL_RECORDS = 20_000;

function positiveLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 1) return fallback;
  return Math.floor(value);
}

export function createWorkerSessionMemoryStore(
  options: WorkerSessionMemoryStoreOptions = {},
): WorkerSessionMemoryStore {
  const maxSessions = positiveLimit(options.maxSessions, DEFAULT_MEMORY_MAX_SESSIONS);
  const maxTotalRecords = positiveLimit(options.maxTotalRecords, DEFAULT_MEMORY_MAX_TOTAL_RECORDS);
  const now = options.now ?? Date.now;
  const entries = new Map<string, WorkerSessionMemorySnapshot>();
  let totalRecords = 0;

  const evictOldest = (keepSessionId: string): void => {
    while (entries.size > maxSessions || totalRecords > maxTotalRecords) {
      let evicted = false;
      for (const candidate of entries.keys()) {
        if (candidate === keepSessionId) continue;
        const removed = entries.get(candidate);
        entries.delete(candidate);
        if (removed !== undefined) {
          totalRecords -= removed.records.length;
        }
        evicted = true;
        break;
      }
      if (!evicted) break;
    }
  };

  return {
    peek(sessionId) {
      const hit = entries.get(sessionId);
      if (hit === undefined) return null;
      entries.delete(sessionId);
      entries.set(sessionId, hit);
      return hit;
    },

    save(snapshot) {
      const existing = entries.get(snapshot.sessionId);
      if (existing !== undefined) {
        entries.delete(snapshot.sessionId);
        totalRecords -= existing.records.length;
      }
      const next: WorkerSessionMemorySnapshot = {
        ...snapshot,
        updatedAt:
          typeof snapshot.updatedAt === 'number' && Number.isFinite(snapshot.updatedAt)
            ? snapshot.updatedAt
            : now(),
      };
      entries.set(snapshot.sessionId, next);
      totalRecords += next.records.length;
      evictOldest(snapshot.sessionId);
      return next;
    },

    delete(sessionId) {
      const existing = entries.get(sessionId);
      if (existing === undefined) return;
      entries.delete(sessionId);
      totalRecords -= existing.records.length;
    },

    clear() {
      entries.clear();
      totalRecords = 0;
    },

    size() {
      return entries.size;
    },
  };
}

let defaultSharedMemoryStore: WorkerSessionMemoryStore | null = null;

export function sharedWorkerSessionMemoryStore(): WorkerSessionMemoryStore {
  defaultSharedMemoryStore ??= createWorkerSessionMemoryStore();
  return defaultSharedMemoryStore;
}

export function peekWorkerSessionMemory(sessionId: string): WorkerSessionMemorySnapshot | null {
  return sharedWorkerSessionMemoryStore().peek(sessionId);
}

export function saveWorkerSessionMemory(
  snapshot: WorkerSessionMemorySnapshot,
): WorkerSessionMemorySnapshot {
  return sharedWorkerSessionMemoryStore().save(snapshot);
}
