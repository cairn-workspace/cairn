import type { OarSessionRecordsResponse } from '@cairn/shared';
import { type ReadOarSessionRecordsOptions, readOarSessionRecords } from './api.js';
import { peekWorkerSessionMemory, saveWorkerSessionMemory } from './session-memory-store.js';
import { sharedStreamCache } from './stream-cache.js';
import {
  displayItemOfStreamRecord,
  mergeStreamRecords,
  nextStreamAfterSeq,
} from './stream-model.js';

export const NEWEST_PAGE_RECORDS = 200;

export const NEWEST_PAGE_QUERY: ReadOarSessionRecordsOptions = {
  viewKind: 'worker',
  limit: NEWEST_PAGE_RECORDS,
};

const MAX_PREFETCHED_SESSIONS = 8;
const SETTLED_PREFETCH_TTL_MS = 15_000;
const FRESH_MEMORY_TTL_MS = 5_000;

interface PrefetchedPage {
  sessionId: string;
  page: Promise<OarSessionRecordsResponse>;
  settledAt: number | null;
  failed: boolean;
}

const prefetchedPages = new Map<string, PrefetchedPage>();

function evictOldestPrefetched(): void {
  while (prefetchedPages.size > MAX_PREFETCHED_SESSIONS) {
    const oldest = prefetchedPages.keys().next().value;
    if (oldest === undefined) break;
    prefetchedPages.delete(oldest);
  }
}

function seedMemoryAndCache(sessionId: string, response: OarSessionRecordsResponse): void {
  const page = response.records.filter((record) => record.sessionId === sessionId);
  const existing = peekWorkerSessionMemory(sessionId);
  const pageStart = page[0]?.globalSeq;
  const contiguousWithExisting =
    existing !== null &&
    (pageStart === undefined || (existing.records.at(-1)?.globalSeq ?? 0) >= pageStart - 1);
  const records = contiguousWithExisting ? mergeStreamRecords(existing.records, page) : page;
  const items = records.map(displayItemOfStreamRecord);
  const afterSeq = nextStreamAfterSeq({
    afterSeq: existing?.afterSeq ?? 0,
    latestGlobalSeq: response.latestGlobalSeq,
    records,
  });
  const shouldUpdateMemory =
    existing === null ||
    response.latestGlobalSeq > existing.afterSeq ||
    afterSeq > existing.afterSeq ||
    existing.records.length === 0;
  if (shouldUpdateMemory) {
    saveWorkerSessionMemory({
      sessionId,
      records,
      items,
      afterSeq,
      hasOlder: contiguousWithExisting
        ? (existing?.hasOlder ?? response.nextBeforeSeq !== null)
        : response.nextBeforeSeq !== null,
      olderLoaded: contiguousWithExisting ? (existing?.olderLoaded ?? false) : false,
      summary: response.summary,
      updatedAt: Date.now(),
    });
  }
  void sharedStreamCache()
    .save(sessionId, { checkpoint: response.checkpoint, records: page })
    .catch(() => undefined);
}

export function prefetchNewestPage(sessionId: string): void {
  const now = Date.now();
  const cachedMem = peekWorkerSessionMemory(sessionId);
  if (
    cachedMem !== null &&
    cachedMem.records.length > 0 &&
    now - cachedMem.updatedAt < FRESH_MEMORY_TTL_MS
  ) {
    return;
  }
  const existing = prefetchedPages.get(sessionId);
  if (
    existing !== undefined &&
    !existing.failed &&
    (existing.settledAt === null || now - existing.settledAt < SETTLED_PREFETCH_TTL_MS)
  ) {
    prefetchedPages.delete(sessionId);
    prefetchedPages.set(sessionId, existing);
    return;
  }
  const entry: PrefetchedPage = {
    sessionId,
    page: readOarSessionRecords(sessionId, NEWEST_PAGE_QUERY),
    settledAt: null,
    failed: false,
  };
  prefetchedPages.set(sessionId, entry);
  evictOldestPrefetched();
  entry.page.then(
    (response) => {
      entry.settledAt = Date.now();
      seedMemoryAndCache(sessionId, response);
    },
    () => {
      entry.failed = true;
      if (prefetchedPages.get(sessionId) === entry) {
        prefetchedPages.delete(sessionId);
      }
    },
  );
}

export function takePrefetchedNewestPage(
  sessionId: string,
): Promise<OarSessionRecordsResponse> | null {
  const entry = prefetchedPages.get(sessionId);
  if (entry === undefined) return null;
  prefetchedPages.delete(sessionId);
  if (entry.failed) return null;
  if (entry.settledAt !== null && Date.now() - entry.settledAt > SETTLED_PREFETCH_TTL_MS) {
    return null;
  }
  return entry.page;
}
