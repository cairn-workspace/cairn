import { fetchOarRecords } from "../api/oar-and-streams";
import type { CairnOarSession, HostConfig, OarStreamRecord } from "../api/types";
import { mergeRecords, lastSeqIn } from "./record-stream";

export const OAR_SESSION_CACHE_MAX = 24;
const INCREMENTAL_PAGE_LIMIT = 1000;
const INCREMENTAL_MAX_PAGES = 5;

export interface CachedOarSessionSnapshot {
  readonly hostUrl: string;
  readonly sessionId: string;
  readonly records: OarStreamRecord[];
  readonly latestGlobalSeq: number;
  readonly nativeAgents: string[][];
  readonly session: CairnOarSession | null;
  readonly earlierNextBeforeSeq: number | null;
  readonly earlierExhausted: boolean;
  readonly loadedEarlier: boolean;
}

const sessionCache = new Map<string, CachedOarSessionSnapshot>();

function cacheKey(hostUrl: string, sessionId: string): string {
  return `${hostUrl}\0${sessionId}`;
}

export function getCachedOarSession(
  hostUrl: string,
  sessionId: string,
): CachedOarSessionSnapshot | null {
  const key = cacheKey(hostUrl, sessionId);
  const hit = sessionCache.get(key);
  if (!hit) return null;
  sessionCache.delete(key);
  sessionCache.set(key, hit);
  return hit;
}

export function saveCachedOarSession(snapshot: CachedOarSessionSnapshot): void {
  if (snapshot.records.length === 0) return;
  const key = cacheKey(snapshot.hostUrl, snapshot.sessionId);
  sessionCache.delete(key);
  sessionCache.set(key, snapshot);
  while (sessionCache.size > OAR_SESSION_CACHE_MAX) {
    const oldest = sessionCache.keys().next().value;
    if (oldest === undefined) break;
    sessionCache.delete(oldest);
  }
}

export function deleteCachedOarSession(hostUrl: string, sessionId: string): void {
  sessionCache.delete(cacheKey(hostUrl, sessionId));
}

export function clearCachedOarSessions(): void {
  sessionCache.clear();
}

export type IncrementalOarFetchResult =
  | {
      readonly mode: "delta";
      readonly records: OarStreamRecord[];
      readonly latestGlobalSeq: number;
      readonly nativeAgents: string[][];
    }
  | {
      readonly mode: "reset";
    };

export async function fetchIncrementalOarRecords(
  host: HostConfig,
  sessionId: string,
  afterSeq: number,
): Promise<IncrementalOarFetchResult> {
  let cursor = afterSeq;
  let collected: OarStreamRecord[] = [];
  let latestGlobalSeq = afterSeq;
  let nativeAgents: string[][] = [];
  for (let pageIndex = 0; pageIndex < INCREMENTAL_MAX_PAGES; pageIndex += 1) {
    const page = await fetchOarRecords(host, sessionId, INCREMENTAL_PAGE_LIMIT, undefined, cursor);
    if (page.latestGlobalSeq < afterSeq) {
      return { mode: "reset" };
    }
    latestGlobalSeq = Math.max(latestGlobalSeq, page.latestGlobalSeq);
    nativeAgents = page.nativeAgents;
    if (page.records.length === 0) {
      return { mode: "delta", records: collected, latestGlobalSeq, nativeAgents };
    }
    collected = collected.length === 0 ? page.records : mergeRecords(collected, page.records);
    const tailSeq = Math.max(cursor, lastSeqIn(collected));
    if (tailSeq >= page.latestGlobalSeq || page.records.length < INCREMENTAL_PAGE_LIMIT) {
      return { mode: "delta", records: collected, latestGlobalSeq: Math.max(latestGlobalSeq, tailSeq), nativeAgents };
    }
    if (tailSeq <= cursor) {
      return { mode: "reset" };
    }
    cursor = tailSeq;
  }
  return { mode: "reset" };
}
