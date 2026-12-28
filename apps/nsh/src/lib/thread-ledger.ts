import { isChiefReplyId, isChiefStepReplyId } from "../../../../packages/shared/src/records/chief-reply-ids";
import type { CairnMessage } from "../api/types";
import { extractMessageText } from "./format";

export const LOCAL_MESSAGE_PREFIX = "local-";
export const LOCAL_PARTIAL_PREFIX = "local-partial-";

export function isLocalPartialMessage(message: Pick<CairnMessage, "id">): boolean {
  return message.id.startsWith(LOCAL_PARTIAL_PREFIX);
}

export function isOptimisticMessage(message: Pick<CairnMessage, "id">): boolean {
  return message.id.startsWith(LOCAL_MESSAGE_PREFIX) && !isLocalPartialMessage(message);
}

export function messageSendKey(message: Pick<CairnMessage, "id" | "clientMessageId">): string | null {
  const cid = typeof message.clientMessageId === "string" ? message.clientMessageId.trim() : "";
  if (cid.length > 0) return `client:${cid}`;
  if (isOptimisticMessage(message)) {
    const derived = message.id.slice(LOCAL_MESSAGE_PREFIX.length).trim();
    if (derived.length > 0) return `client:${derived}`;
  }
  return null;
}

function messageTimestamp(message: Pick<CairnMessage, "createdAt">): number | null {
  const raw = message.createdAt;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function insertInChronologicalOrder(list: readonly CairnMessage[], incoming: CairnMessage): CairnMessage[] {
  const incomingTs = messageTimestamp(incoming);
  if (incomingTs === null || list.length === 0) return [...list, incoming];
  let lastValidTs: number | null = null;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const ts = messageTimestamp(list[i]!);
    if (ts !== null) {
      lastValidTs = ts;
      break;
    }
  }
  if (lastValidTs === null || incomingTs >= lastValidTs) return [...list, incoming];
  let insertAt = list.length;
  for (let i = 0; i < list.length; i += 1) {
    const ts = messageTimestamp(list[i]!);
    if (ts !== null && ts > incomingTs) {
      insertAt = i;
      break;
    }
  }
  return [...list.slice(0, insertAt), incoming, ...list.slice(insertAt)];
}

function isTombstoned(id: string, tombstones?: ReadonlySet<string>): boolean {
  return tombstones !== undefined && tombstones.has(id);
}

function matchesOptimisticUserByText(optimistic: CairnMessage, incoming: CairnMessage): boolean {
  if (!isOptimisticMessage(optimistic)) return false;
  if (incoming.role !== "user") return false;
  if (typeof incoming.clientMessageId === "string" && incoming.clientMessageId.trim().length > 0) {
    return false;
  }
  return extractMessageText(optimistic.content) === extractMessageText(incoming.content);
}

function matchesSameLogicalMessage(existing: CairnMessage, candidate: CairnMessage): boolean {
  if (existing.id === candidate.id) return true;
  const existingKey = messageSendKey(existing);
  const candidateKey = messageSendKey(candidate);
  if (existingKey !== null && candidateKey !== null && existingKey === candidateKey) {
    return true;
  }
  return (
    matchesOptimisticUserByText(existing, candidate) ||
    matchesOptimisticUserByText(candidate, existing)
  );
}

export function appendOptimisticMessage(
  list: readonly CairnMessage[],
  optimistic: CairnMessage,
  tombstones?: ReadonlySet<string>,
): CairnMessage[] {
  if (isTombstoned(optimistic.id, tombstones)) return list.filter((m) => !isTombstoned(m.id, tombstones));
  const key = messageSendKey(optimistic);
  const filtered = list.filter((m) => !isTombstoned(m.id, tombstones));
  if (filtered.some((m) => m.id === optimistic.id || (key !== null && messageSendKey(m) === key))) {
    return filtered;
  }
  return [...filtered, optimistic];
}

export function applyIncomingStreamMessage(
  list: readonly CairnMessage[],
  incoming: CairnMessage,
  tombstones?: ReadonlySet<string>,
): CairnMessage[] {
  if (isTombstoned(incoming.id, tombstones)) {
    return list.filter((m) => !isTombstoned(m.id, tombstones));
  }
  const incomingKey = messageSendKey(incoming);
  let matchedFallback = false;
  let removedPartial = false;
  const withoutDup = list.filter((m) => {
    if (isTombstoned(m.id, tombstones)) return false;
    if (m.id === incoming.id) return false;
    if (incoming.role === "assistant" && !removedPartial && isLocalPartialMessage(m)) {
      removedPartial = true;
      return false;
    }
    if (incomingKey !== null && isOptimisticMessage(m) && messageSendKey(m) === incomingKey) {
      return false;
    }
    if (!matchedFallback && matchesOptimisticUserByText(m, incoming)) {
      matchedFallback = true;
      return false;
    }
    return true;
  });
  return insertInChronologicalOrder(withoutDup, incoming);
}

export function reconcileServerAck(
  list: readonly CairnMessage[],
  localId: string,
  saved: CairnMessage,
  tombstones?: ReadonlySet<string>,
): CairnMessage[] {
  const clean = list.filter((m) => !isTombstoned(m.id, tombstones));
  if (isTombstoned(saved.id, tombstones)) {
    return clean.filter((m) => m.id !== localId);
  }
  const savedKey = messageSendKey(saved);
  if (clean.some((m) => m.id === saved.id)) {
    return clean.filter((m) => {
      if (m.id === localId) return false;
      if (savedKey !== null && isOptimisticMessage(m) && messageSendKey(m) === savedKey) return false;
      return true;
    });
  }
  let replaced = false;
  const next = clean.map((m) => {
    if (
      !replaced &&
      (m.id === localId || (savedKey !== null && isOptimisticMessage(m) && messageSendKey(m) === savedKey))
    ) {
      replaced = true;
      return saved;
    }
    return m;
  });
  return replaced ? next : [...next, saved];
}

export interface ReconcileSnapshotOptions {
  pageSize: number;
  fetchStartedAt: number;
  lastLiveWriteAt: number;
  tombstones?: ReadonlySet<string>;
}

export function reconcileFetchedSnapshot(
  shown: readonly CairnMessage[],
  latest: readonly CairnMessage[],
  arrived: readonly CairnMessage[],
  opts: ReconcileSnapshotOptions,
): CairnMessage[] {
  const { pageSize, fetchStartedAt, lastLiveWriteAt, tombstones } = opts;
  const cleanShown = shown.filter((m) => !isTombstoned(m.id, tombstones) && !isLocalPartialMessage(m));
  const cleanLatest = latest.filter((m) => !isTombstoned(m.id, tombstones));
  const cleanArrived = arrived.filter((m) => !isTombstoned(m.id, tombstones));

  let merged: CairnMessage[];
  if (cleanLatest.length >= pageSize) {
    const firstId = cleanLatest[0]?.id;
    const overlap = firstId ? cleanShown.findIndex((m) => m.id === firstId) : -1;
    merged = overlap > 0 ? [...cleanShown.slice(0, overlap), ...cleanLatest] : [...cleanLatest];
    for (const candidate of cleanShown) {
      if (!isOptimisticMessage(candidate)) continue;
      if (merged.some((existing) => matchesSameLogicalMessage(existing, candidate))) {
        continue;
      }
      merged.push(candidate);
    }
  } else {
    merged = [...cleanLatest];
    const preserveLive = lastLiveWriteAt >= fetchStartedAt;
    for (const candidate of cleanShown) {
      const keep = isOptimisticMessage(candidate) || preserveLive;
      if (!keep) continue;
      if (merged.some((existing) => matchesSameLogicalMessage(existing, candidate))) {
        continue;
      }
      merged.push(candidate);
    }
  }

  for (const incoming of cleanArrived) {
    merged = applyIncomingStreamMessage(merged, incoming, tombstones);
  }
  return merged;
}

export function activeRunStepId(currentRun: unknown): string | null {
  if (currentRun === null || typeof currentRun !== "object" || !("stepId" in currentRun)) {
    return null;
  }
  const value = (currentRun as { stepId?: unknown }).stepId;
  return typeof value === "string" && value.length > 0 ? value : null;
}

export function shouldClearActiveRunOnSettledMessage(
  currentRun: unknown,
  updatedMessages: readonly CairnMessage[],
  incoming: Pick<CairnMessage, "id" | "role">,
): boolean {
  const incomingIndex = updatedMessages.findIndex((m) => m.id === incoming.id);
  if (incomingIndex < 0) {
    return false;
  }
  if (updatedMessages.slice(incomingIndex + 1).some((m) => m.role === "user")) {
    return false;
  }
  const activeStepId = activeRunStepId(currentRun);
  if (
    activeStepId !== null &&
    incoming.role === "assistant" &&
    isChiefReplyId(incoming.id) &&
    !isChiefStepReplyId(incoming.id, activeStepId)
  ) {
    return false;
  }
  return true;
}

export function shouldClearActiveRunOnStepEvent(
  currentRun: unknown,
  step: { id?: unknown; status?: unknown } | undefined,
): boolean {
  const activeStepId = activeRunStepId(currentRun);
  if (
    activeStepId !== null &&
    typeof step?.id === "string" &&
    step.id.length > 0 &&
    step.id !== activeStepId
  ) {
    return false;
  }
  return true;
}
