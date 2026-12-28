import type { HostConfig, OarStreamRecord } from "../api/types";
import { openFastReconnectSse } from "../../../../packages/shared/src/sse-reconnect";

const SILENCE_LIMIT_MS = 30_000;
const RECONNECT_NOTICE_AFTER_MS = 3_000;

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

export interface RecordStreamHandlers {
  onRecords: (records: OarStreamRecord[]) => void;
  onReconnecting: (reconnecting: boolean) => void;
  onExpired: () => void;
}

export function openRecordStream(
  host: HostConfig,
  sessionId: string,
  afterSeq: number,
  handlers: RecordStreamHandlers,
): { close: () => void } {
  let closed = false;
  let cursor = afterSeq;
  let silence: ReturnType<typeof setTimeout> | undefined;
  let notice: ReturnType<typeof setTimeout> | undefined;
  const connected = () => {
    clearTimeout(notice);
    notice = undefined;
    handlers.onReconnecting(false);
  };
  const interrupted = () => {
    notice ??= setTimeout(() => handlers.onReconnecting(true), RECONNECT_NOTICE_AFTER_MS);
  };
  const heard = () => {
    clearTimeout(silence);
    if (closed) return;
    silence = setTimeout(() => {
      interrupted();
      stream.reconnectNow();
      heard();
    }, SILENCE_LIMIT_MS);
  };
  const close = () => {
    closed = true;
    clearTimeout(silence);
    clearTimeout(notice);
    stream.close();
  };
  const stream = openFastReconnectSse({
    url: `${host.url.replace(/\/+$/, "")}/api/oar/sessions/${encodeURIComponent(sessionId)}/events?viewKind=worker`,
    headers: { Authorization: `Bearer ${host.token}` },
    initialAfterSeq: afterSeq,
    maxBackoffMs: 10_000,
    windowTarget: null,
    documentTarget: null,
    onStateChange: (state) => {
      if (closed) return;
      if (state === "open") connected();
      if (state === "reconnecting") interrupted();
    },
    onHeartbeat: () => {
      if (closed) return;
      heard();
    },
    onEvent: ({ data }) => {
      if (closed) return;
      heard();
      if (!data) return;
      const event = JSON.parse(data) as { type?: string; sessionId?: string; records?: OarStreamRecord[] };
      if (event.type !== "records" || event.sessionId !== sessionId || !event.records) return;
      const fresh = event.records.filter((r) => r.globalSeq > cursor);
      if (fresh.length === 0) return;
      cursor = Math.max(...fresh.map((r) => r.globalSeq));
      handlers.onRecords(fresh);
    },
    onCursorExpired: () => {
      if (closed) return;
      close();
      handlers.onExpired();
    },
  });
  heard();
  return { close };
}
