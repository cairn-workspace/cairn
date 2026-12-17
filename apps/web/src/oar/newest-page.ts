import type { OarSessionRecordsResponse } from '@cairn/shared';
import { type ReadOarSessionRecordsOptions, readOarSessionRecords } from './api.js';

export const NEWEST_PAGE_RECORDS = 200;

export const NEWEST_PAGE_QUERY: ReadOarSessionRecordsOptions = {
  viewKind: 'worker',
  limit: NEWEST_PAGE_RECORDS,
};

interface PrefetchedPage {
  sessionId: string;
  page: Promise<OarSessionRecordsResponse>;
  settled: boolean;
}

let prefetched: PrefetchedPage | null = null;

export function prefetchNewestPage(sessionId: string): void {
  if (prefetched?.sessionId === sessionId && !prefetched.settled) return;
  const entry: PrefetchedPage = {
    sessionId,
    page: readOarSessionRecords(sessionId, NEWEST_PAGE_QUERY),
    settled: false,
  };
  const settle = () => {
    entry.settled = true;
  };
  entry.page.then(settle, settle);
  prefetched = entry;
}

export function takePrefetchedNewestPage(
  sessionId: string,
): Promise<OarSessionRecordsResponse> | null {
  if (prefetched?.sessionId !== sessionId) return null;
  const { page } = prefetched;
  prefetched = null;
  return page;
}
