import type { HostConfig, OarStreamRecord } from "../api/types";
import { type RecordStreamHandlers, subscribeHostOarRecordStream } from "./oar-ws-multiplexer";

export type { RecordStreamHandlers };

export function mergeRecords(existing: OarStreamRecord[], incoming: OarStreamRecord[]): OarStreamRecord[] {
  const last = existing.at(-1)?.globalSeq ?? 0;
  if (incoming.every((r, i) => r.globalSeq > (i ? incoming[i - 1].globalSeq : last)))
    return [...existing, ...incoming];
  const bySeq = new Map([...existing, ...incoming].map((r) => [r.globalSeq, r]));
  return [...bySeq.values()].sort((a, b) => a.globalSeq - b.globalSeq);
}

export function joinNewestPage(existing: OarStreamRecord[], page: OarStreamRecord[]): OarStreamRecord[] {
  const start = page[0]?.globalSeq ?? 0;
  const end = existing.at(-1)?.globalSeq ?? 0;
  return end >= start - 1 ? mergeRecords(existing, page) : page;
}

export function changesSessionStatus(records: OarStreamRecord[]): boolean {
  return records.some(
    (r) =>
      ["lifecycle", "question", "approval", "error"].includes(r.kind) ||
      (r.kind === "tool" && /helper/i.test(String(r.payload?.tool ?? r.payload?.name ?? ""))),
  );
}

export function openRecordStream(
  host: HostConfig,
  sessionId: string,
  afterSeq: number,
  handlers: RecordStreamHandlers,
): { close: () => void } {
  return subscribeHostOarRecordStream(host.url, sessionId, afterSeq, handlers);
}

export interface EarlierCursorState {
  nextBeforeSeq: number | null;
  exhausted: boolean;
}

export function resolveInitialEarlierCursor(
  records: readonly OarStreamRecord[],
  serverNextBeforeSeq: number | null | undefined,
): EarlierCursorState {
  if (serverNextBeforeSeq === null) {
    return { nextBeforeSeq: null, exhausted: true };
  }
  if (typeof serverNextBeforeSeq === "number") {
    return serverNextBeforeSeq > 1
      ? { nextBeforeSeq: serverNextBeforeSeq, exhausted: false }
      : { nextBeforeSeq: null, exhausted: true };
  }
  const first = records[0]?.globalSeq ?? 1;
  return first > 1
    ? { nextBeforeSeq: first, exhausted: false }
    : { nextBeforeSeq: null, exhausted: true };
}

export function resolveNextEarlierCursor(params: {
  requestedBeforeSeq: number;
  prevRecords: readonly OarStreamRecord[];
  pageRecords: readonly OarStreamRecord[];
  serverNextBeforeSeq: number | null | undefined;
}): EarlierCursorState & { merged: OarStreamRecord[]; advanced: boolean } {
  const merged = mergeRecords([...params.pageRecords], [...params.prevRecords]);
  const prevFirst = params.prevRecords[0]?.globalSeq ?? 1;
  const nextFirst = merged[0]?.globalSeq ?? 1;
  const advanced = nextFirst < prevFirst || merged.length > params.prevRecords.length;
  if (params.serverNextBeforeSeq === null || params.pageRecords.length === 0) {
    return { merged, advanced, nextBeforeSeq: null, exhausted: true };
  }
  if (typeof params.serverNextBeforeSeq === "number") {
    if (params.serverNextBeforeSeq <= 1 || params.serverNextBeforeSeq >= params.requestedBeforeSeq) {
      return { merged, advanced, nextBeforeSeq: null, exhausted: true };
    }
    return { merged, advanced, nextBeforeSeq: params.serverNextBeforeSeq, exhausted: false };
  }
  if (!advanced || nextFirst <= 1) {
    return { merged, advanced, nextBeforeSeq: null, exhausted: true };
  }
  return { merged, advanced, nextBeforeSeq: nextFirst, exhausted: false };
}

export function hasMoreEarlierRecords(
  records: readonly OarStreamRecord[],
  nextBeforeSeq: number | null,
  exhausted: boolean,
): boolean {
  if (exhausted || records.length === 0) return false;
  if (nextBeforeSeq !== null) return nextBeforeSeq > 1;
  return (records[0]?.globalSeq ?? 1) > 1;
}
