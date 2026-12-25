import type { CairnMessage } from "../api/types";
import { extractMessageText } from "./format";

export const LOCAL_MESSAGE_PREFIX = "local-";

export function isOptimisticMessage(message: Pick<CairnMessage, "id">): boolean {
  return message.id.startsWith(LOCAL_MESSAGE_PREFIX);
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
  const withoutDup = list.filter((m) => {
    if (isTombstoned(m.id, tombstones)) return false;
    if (m.id === incoming.id) return false;
    if (incomingKey !== null && isOptimisticMessage(m) && messageSendKey(m) === incomingKey) {
      return false;
    }
    if (!matchedFallback && matchesOptimisticUserByText(m, incoming)) {
      matchedFallback = true;
      return false;
    }
    return true;
  });
  return [...withoutDup, incoming];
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
  const cleanShown = shown.filter((m) => !isTombstoned(m.id, tombstones));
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
