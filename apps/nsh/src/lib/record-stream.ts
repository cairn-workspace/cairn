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
