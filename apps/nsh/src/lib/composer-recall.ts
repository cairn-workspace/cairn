import type { CairnMessage } from "../api/types";
import { extractMessageText } from "./format";
import type { OfflineOutboxItem } from "./offline-outbox";
import type { TraceItem } from "./work-trace";

export function lastSentConversationText(
  messages: readonly CairnMessage[],
  offline: readonly OfflineOutboxItem[] = [],
): string | null {
  const queued = offline.findLast((item) => item.content.trim().length > 0);
  if (queued) return queued.content;
  const sent = messages.findLast((m) => m.role === "user" && extractMessageText(m.content).trim().length > 0);
  return sent ? extractMessageText(sent.content) : null;
}

export function lastSentOarText(
  items: readonly TraceItem[],
  pending: readonly { text: string }[] = [],
  offline: readonly OfflineOutboxItem[] = [],
  queued: readonly { text: string }[] = [],
): string | null {
  const fromPending = pending.findLast((item) => item.text.trim().length > 0);
  if (fromPending) return fromPending.text;
  const fromQueued = queued.findLast((item) => item.text.trim().length > 0);
  if (fromQueued) return fromQueued.text;
  const fromOffline = offline.findLast((item) => item.content.trim().length > 0);
  if (fromOffline) return fromOffline.content;
  const fromTrace = items.findLast(
    (item) => item.kind === "user" && item.sender !== "coordinator" && item.sender !== "system" && item.text.trim().length > 0,
  );
  return fromTrace ? fromTrace.text : null;
}
