import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { databaseIdentity } from '../../db/identity.js';
import { user } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { safeDecodeURIComponent } from '../../lib/safe-uri.js';
import { observeClientPresenceForHolding } from '../../services/coordinator/holding-updates.js';

export const PRESENCE_TTL_MS = 75_000;
export const DESKTOP_IDLE_THRESHOLD_SEC = 600;
export const SCREEN_LOCK_GRACE_MS = 60_000;
export const DESKTOP_OFFLINE_GRACE_MS = 600_000;

export interface ClientPresenceInput {
  userId: string;
  teamId: string;
  clientId: string;
  kind: 'desktop' | 'web';
  focused: boolean;
  activeThreadId: string | null;
  screenLocked: boolean;
  systemIdleSec: number;
  canNotify: boolean;
  seq: number;
  automation: boolean;
  lastActivityAt?: number;
  userActivity?: boolean;
}

export interface ClientPresenceRecord {
  userId: string;
  teamId: string;
  clientId: string;
  kind: 'desktop' | 'web';
  focused: boolean;
  activeThreadId: string | null;
  screenLocked: boolean;
  systemIdleSec: number;
  canNotify: boolean;
  seq: number;
  lockedSince: number | null;
  updatedAt: number;
}

export type PresenceRoutingDecision =
  | { kind: 'read' }
  | { kind: 'suppressed' }
  | { kind: 'desktop'; clientId: string }
  | { kind: 'pending_away'; dueAt: number }
  | { kind: 'away' };

const clientsByDb = new WeakMap<Db, Map<string, ClientPresenceRecord>>();

function clientMap(db: Db): Map<string, ClientPresenceRecord> {
  const root = databaseIdentity(db);
  let map = clientsByDb.get(root);
  if (map === undefined) {
    map = new Map();
    clientsByDb.set(root, map);
  }
  return map;
}

function presenceKey(userId: string, clientId: string): string {
  return `${userId}\0${clientId}`;
}

function purgeExpired(map: Map<string, ClientPresenceRecord>, now: number): void {
  for (const [key, entry] of map) {
    if (now - entry.updatedAt >= PRESENCE_TTL_MS) map.delete(key);
  }
}

function activeEntries(db: Db, userId: string, now: number): ClientPresenceRecord[] {
  const map = clientMap(db);
  purgeExpired(map, now);
  const out: ClientPresenceRecord[] = [];
  for (const entry of map.values()) {
    if (entry.userId === userId) out.push(entry);
  }
  return out;
}

function isHumanPresent(entry: ClientPresenceRecord): boolean {
  return !entry.screenLocked && entry.systemIdleSec < DESKTOP_IDLE_THRESHOLD_SEC;
}

export function recordClientPresence(
  db: Db,
  input: ClientPresenceInput,
): { accepted: boolean; shouldReconcile: boolean } {
  if (input.automation) return { accepted: false, shouldReconcile: false };
  const now = nowMs();
  const map = clientMap(db);
  purgeExpired(map, now);
  const key = presenceKey(input.userId, input.clientId);
  const existing = map.get(key);
  if (existing !== undefined && input.seq < existing.seq) {
    return { accepted: false, shouldReconcile: false };
  }
  const record: ClientPresenceRecord = {
    userId: input.userId,
    teamId: input.teamId,
    clientId: input.clientId,
    kind: input.kind,
    focused: input.focused,
    activeThreadId: input.activeThreadId,
    screenLocked: input.screenLocked,
    systemIdleSec: input.systemIdleSec,
    canNotify: input.canNotify,
    seq: input.seq,
    lockedSince: input.screenLocked ? (existing?.lockedSince ?? now) : null,
    updatedAt: now,
  };
  map.set(key, record);
  const atActiveDesktop = input.kind === 'desktop' && input.canNotify && isHumanPresent(record);
  if (atActiveDesktop) {
    databaseIdentity(db)
      .update(user)
      .set({ lastDesktopActiveAt: now })
      .where(eq(user.id, input.userId))
      .run();
  }
  const focusedHumans = input.focused && isHumanPresent(record);
  observeClientPresenceForHolding(db, {
    userId: input.userId,
    teamId: input.teamId,
    focused: input.focused,
    screenLocked: input.screenLocked,
    systemIdleSec: input.systemIdleSec,
    ...(input.lastActivityAt !== undefined ? { lastActivityAt: input.lastActivityAt } : {}),
    ...(input.userActivity !== undefined ? { userActivity: input.userActivity } : {}),
    now,
  });
  return { accepted: true, shouldReconcile: atActiveDesktop || focusedHumans };
}

export function clearClientPresence(
  db: Db,
  userId: string,
  clientId: string,
  seq?: number,
): boolean {
  const map = clientMap(db);
  const key = presenceKey(userId, clientId);
  const existing = map.get(key);
  if (existing === undefined) return false;
  if (seq !== undefined && seq < existing.seq) return false;
  return map.delete(key);
}

export function entityIdFromHref(href: string): string | null {
  const nativePath = /^cairn:\/\/(?:todo|chief|coordinator)\/([^/?#]+)/i.exec(href);
  if (nativePath?.[1] !== undefined) return safeDecodeURIComponent(nativePath[1]);
  const nativeQuery = /^cairn:\/\/(?:todo|chief|coordinator)\?(?:.*&)?id=([^&#]+)/i.exec(href);
  if (nativeQuery?.[1] !== undefined) return safeDecodeURIComponent(nativeQuery[1]);
  const todoPath = /^\/app\/todo\/([^/?#]+)/.exec(href);
  if (todoPath?.[1] !== undefined) return safeDecodeURIComponent(todoPath[1]);
  const threadQuery = /^\/app\?(?:.*&)?thread=([^&#]+)/.exec(href);
  if (threadQuery?.[1] !== undefined) return safeDecodeURIComponent(threadQuery[1]);
  const chiefQuery = /^\/app\?(?:.*&)?chief=([^&#]+)/.exec(href);
  if (chiefQuery?.[1] !== undefined) return safeDecodeURIComponent(chiefQuery[1]);
  return null;
}

export function isViewingThread(db: Db, userId: string, teamId: string, href: string): boolean {
  const entityId = entityIdFromHref(href);
  if (entityId === null) return false;
  const entries = activeEntries(db, userId, nowMs());
  return entries.some(
    (entry) =>
      entry.teamId === teamId &&
      entry.focused &&
      entry.activeThreadId === entityId &&
      isHumanPresent(entry),
  );
}

function pickBestTarget(candidates: readonly ClientPresenceRecord[]): ClientPresenceRecord | null {
  if (candidates.length === 0) return null;
  const sorted = [...candidates].sort((a, b) => {
    if (a.systemIdleSec !== b.systemIdleSec) return a.systemIdleSec - b.systemIdleSec;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.clientId.localeCompare(b.clientId);
  });
  return sorted[0] ?? null;
}

export function evaluatePresenceRouting(
  db: Db,
  userId: string,
  entityId: string,
  now = nowMs(),
): PresenceRoutingDecision {
  const entries = activeEntries(db, userId, now);
  const present = entries.filter(isHumanPresent);
  const focusedHumans = present.filter((entry) => entry.focused);
  if (focusedHumans.some((entry) => entry.activeThreadId === entityId)) {
    return { kind: 'read' };
  }
  if (focusedHumans.length > 0) {
    return { kind: 'suppressed' };
  }

  const desktops = entries.filter((entry) => entry.kind === 'desktop');
  const bestDesktop = pickBestTarget(
    present.filter((entry) => entry.kind === 'desktop' && entry.canNotify),
  );
  if (bestDesktop !== null) {
    return { kind: 'desktop', clientId: bestDesktop.clientId };
  }

  if (desktops.length === 0) {
    const bestWeb = pickBestTarget(
      present.filter((entry) => entry.kind === 'web' && !entry.focused && entry.canNotify),
    );
    if (bestWeb !== null) {
      return { kind: 'desktop', clientId: bestWeb.clientId };
    }
  }

  if (present.some((entry) => entry.kind === 'desktop' && !entry.canNotify)) {
    return { kind: 'away' };
  }

  let dueAt: number | null = null;
  for (const entry of desktops) {
    if (entry.screenLocked && entry.lockedSince !== null && entry.canNotify) {
      const candidate = entry.lockedSince + SCREEN_LOCK_GRACE_MS;
      if (dueAt === null || candidate > dueAt) dueAt = candidate;
    }
  }
  if (desktops.length === 0) {
    const row = databaseIdentity(db)
      .select({ lastDesktopActiveAt: user.lastDesktopActiveAt })
      .from(user)
      .where(eq(user.id, userId))
      .get();
    if (row?.lastDesktopActiveAt != null) {
      const candidate = row.lastDesktopActiveAt + DESKTOP_OFFLINE_GRACE_MS;
      if (dueAt === null || candidate > dueAt) dueAt = candidate;
    }
  }

  if (dueAt !== null && dueAt > now) {
    return { kind: 'pending_away', dueAt };
  }
  return { kind: 'away' };
}
