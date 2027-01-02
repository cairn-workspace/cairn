import type { HostConfig, OarStreamRecord } from "../api/types";
import { foldRecords, lastSeqOf } from "../../../../packages/shared/src/protocol/stream-fold";
import { type RecordStreamHandlers, subscribeHostOarRecordStream } from "./oar-ws-multiplexer";

export type { RecordStreamHandlers };

export const MAX_LIVE_OAR_RECORDS = 1500;

const DEFAULT_BATCH_DELAY_MS = 80;

export function capLiveRecords(
  records: OarStreamRecord[],
  max = MAX_LIVE_OAR_RECORDS,
): OarStreamRecord[] {
  return records.length > max ? records.slice(-max) : records;
}

/** Where the earlier part begins once the cap has cut `records` to `shown`, so that what was dropped can be loaded again. */
export function cursorAfterCap(
  records: OarStreamRecord[],
  shown: OarStreamRecord[],
): { nextBeforeSeq: number; exhausted: false } | null {
  const first = shown[0];
  return shown.length < records.length && first ? { nextBeforeSeq: first.globalSeq, exhausted: false } : null;
}

export function isBatchableStreamRecord(rec: OarStreamRecord): boolean {
  if (rec.kind === "thinking" || rec.kind === "usage" || rec.kind === "raw") {
    return true;
  }
  const payload = rec.payload;
  if (rec.kind === "tool") {
    return (
      payload?.stage === "input" ||
      payload?.stage === "output" ||
      payload?.stage === "started" ||
      payload?.stage === "ended"
    );
  }
  if (rec.kind === "assistant") {
    return payload?.final !== true && payload?.settled !== true;
  }
  return false;
}

export function createOarRecordBatcher(
  onFlush: (records: OarStreamRecord[]) => void,
  delayMs = DEFAULT_BATCH_DELAY_MS,
) {
  let pending: OarStreamRecord[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.length === 0) return;
    const records = pending;
    pending = [];
    onFlush(records);
  };
  return {
    push(records: OarStreamRecord[]) {
      if (records.length === 0) return;
      for (const rec of records) pending.push(rec);
      if (records.every(isBatchableStreamRecord)) {
        if (!timer) timer = setTimeout(flush, delayMs);
        return;
      }
      flush();
    },
    close: flush,
  };
}

/** The number of the newest record a list holds or stands for. */
export function lastSeqIn(records: OarStreamRecord[]): number {
  const last = records.at(-1);
  return last ? lastSeqOf(last) : 0;
}

/** Both lists in order, each word once: a folded record stands for every record of its run. */
export function mergeRecords(existing: OarStreamRecord[], incoming: OarStreamRecord[]): OarStreamRecord[] {
  const last = existing.at(-1);
  const end = last ? lastSeqOf(last) : 0;
  if (incoming.every((r, i) => r.globalSeq > (i ? lastSeqOf(incoming[i - 1]) : end)))
    return [...existing.slice(0, -1), ...foldRecords(last ? [last, ...incoming] : incoming)];
  const sorted = [...existing, ...incoming].sort(
    (a, b) => a.globalSeq - b.globalSeq || lastSeqOf(a) - lastSeqOf(b),
  );
  const out: OarStreamRecord[] = [];
  let covered = 0;
  for (const record of sorted) {
    if (out.at(-1)?.globalSeq === record.globalSeq) out.pop();
    else if (lastSeqOf(record) <= covered) continue;
    out.push(record);
    covered = lastSeqOf(record);
  }
  return foldRecords(out);
}

export function joinNewestPage(existing: OarStreamRecord[], page: OarStreamRecord[]): OarStreamRecord[] {
  const start = page[0]?.globalSeq ?? 0;
  const last = existing.at(-1);
  return last && lastSeqOf(last) >= start - 1 ? mergeRecords(existing, page) : page;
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
