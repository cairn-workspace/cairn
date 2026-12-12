import type { ComputerActivity } from '@cairn/shared';
import { agentBrowserSessionOfScreen } from '@cairn/shared/agent-browser-session';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { computer, machine } from '../db/schema.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import type { TeamStreamHub } from './events.js';

type ComputerRow = typeof computer.$inferSelect;

const HANDOFF_CLEARED = {
  handoffReason: null,
  handoffStepId: null,
  handoffRequestedAt: null,
} as const;

export const AGENT_BROWSER_PROVIDER_REF = 'agent-browser';
export const BROWSER_ACTIVITY_IDLE_MS = 30_000;

interface BrowserActivityEntry {
  machineId: string;
  teamId: string;
  activeCalls: number;
  idleUntil: number;
  title: string | null;
  todoId: string | null;
  threadId: string | null;
  at: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const browserActivityByDb = new WeakMap<Pick<Db, 'select'>, Map<string, BrowserActivityEntry>>();

function activityStoreOf(db: Pick<Db, 'select'>): Map<string, BrowserActivityEntry> {
  let store = browserActivityByDb.get(db);
  if (store === undefined) {
    store = new Map();
    browserActivityByDb.set(db, store);
  }
  return store;
}

function isEntryInUse(entry: BrowserActivityEntry, now: number): boolean {
  return entry.activeCalls > 0 || now < entry.idleUntil;
}

function publishComputerState(
  hub: Pick<TeamStreamHub, 'publish'> | undefined,
  teamId: string,
): void {
  hub?.publish(teamId, () => ({ type: 'computer.state' }));
}

export function agentBrowserScopeKey(chiefId: string): string {
  return `browser:${chiefId}`;
}

export function agentBrowserComputer(
  db: Pick<Db, 'select'>,
  chiefId: string,
): ComputerRow | undefined {
  return db
    .select()
    .from(computer)
    .where(eq(computer.scopeKey, agentBrowserScopeKey(chiefId)))
    .get();
}

export function canStreamAgentBrowser(db: Pick<Db, 'select'>, machineId: string): boolean {
  return (
    db
      .select()
      .from(machine)
      .where(eq(machine.id, machineId))
      .get()
      ?.capabilities?.machineTools?.some(
        (tool) => tool.name === 'browser_navigate' && tool.ready,
      ) === true
  );
}

export function clearAgentBrowserActivity(
  db: Pick<Db, 'select'>,
  scopeKey: string,
  hub?: Pick<TeamStreamHub, 'publish'>,
): void {
  const store = browserActivityByDb.get(db);
  if (store === undefined) return;
  const entry = store.get(scopeKey);
  if (entry === undefined) return;
  if (entry.timer !== null) {
    clearTimeout(entry.timer);
    entry.timer = null;
  }
  const wasInUse = isEntryInUse(entry, nowMs());
  store.delete(scopeKey);
  if (wasInUse) {
    publishComputerState(hub, entry.teamId);
  }
}

export function readAgentBrowserActivity(
  db: Pick<Db, 'select'>,
  scopeKey: string,
  machineId: string,
  now: number = nowMs(),
): ComputerActivity | null {
  const entry = browserActivityByDb.get(db)?.get(scopeKey);
  if (entry === undefined || entry.machineId !== machineId) return null;
  return {
    inUse: isEntryInUse(entry, now),
    title: entry.title,
    todoId: entry.todoId,
    threadId: entry.threadId,
    at: entry.at,
  };
}

export function beginAgentBrowserActivity(input: {
  readonly db: Pick<Db, 'select'>;
  readonly hub?: Pick<TeamStreamHub, 'publish'> | undefined;
  readonly teamId: string;
  readonly scopeKey: string;
  readonly machineId: string;
  readonly title: string | null;
  readonly todoId?: string | null | undefined;
  readonly threadId?: string | null | undefined;
  readonly idleMs?: number | undefined;
}): () => void {
  const idleMs = input.idleMs ?? BROWSER_ACTIVITY_IDLE_MS;
  const now = nowMs();
  const store = activityStoreOf(input.db);
  const prev = store.get(input.scopeKey);
  if (prev?.timer !== null && prev?.timer !== undefined) {
    clearTimeout(prev.timer);
    prev.timer = null;
  }
  const sameMachine = prev !== undefined && prev.machineId === input.machineId;
  const wasInUse = sameMachine && isEntryInUse(prev, now);
  const prevWasInUse = prev !== undefined && isEntryInUse(prev, now);
  const prevTeamId = prev?.teamId;
  const entry: BrowserActivityEntry =
    prev !== undefined && sameMachine && wasInUse
      ? prev
      : {
          machineId: input.machineId,
          teamId: input.teamId,
          activeCalls: 0,
          idleUntil: 0,
          title: null,
          todoId: null,
          threadId: null,
          at: now,
          timer: null,
        };
  entry.machineId = input.machineId;
  entry.teamId = input.teamId;
  entry.activeCalls += 1;
  entry.idleUntil = now + idleMs;
  entry.title = input.title ?? entry.title;
  entry.todoId = input.todoId ?? entry.todoId;
  entry.threadId = input.threadId ?? entry.threadId;
  entry.at = now;
  store.set(input.scopeKey, entry);

  if (!wasInUse) {
    publishComputerState(input.hub, input.teamId);
    if (prevWasInUse && prevTeamId !== undefined && prevTeamId !== input.teamId) {
      publishComputerState(input.hub, prevTeamId);
    }
  }

  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    const current = store.get(input.scopeKey);
    if (current !== entry) return;
    entry.activeCalls = Math.max(0, entry.activeCalls - 1);
    const endedAt = nowMs();
    entry.at = endedAt;
    entry.idleUntil = endedAt + idleMs;
    if (entry.activeCalls > 0) return;
    if (entry.timer !== null) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    const scheduleIdleFlip = (delayMs: number) => {
      const timer = setTimeout(() => {
        if (store.get(input.scopeKey) !== entry) return;
        entry.timer = null;
        if (entry.activeCalls !== 0) return;
        const remaining = entry.idleUntil - nowMs();
        if (remaining > 0) {
          scheduleIdleFlip(remaining);
          return;
        }
        publishComputerState(input.hub, entry.teamId);
      }, delayMs);
      timer.unref?.();
      entry.timer = timer;
    };
    scheduleIdleFlip(idleMs);
  };
}

export function pinAgentBrowserComputer(
  db: Db,
  teamId: string,
  chiefId: string,
  machineId: string,
  hub?: Pick<TeamStreamHub, 'publish'>,
): void {
  const now = nowMs();
  const existing = agentBrowserComputer(db, chiefId);
  if (existing === undefined) {
    db.insert(computer)
      .values({
        id: newRecordId(),
        teamId,
        scopeKey: agentBrowserScopeKey(chiefId),
        machineId,
        kind: 'browser',
        providerRef: AGENT_BROWSER_PROVIDER_REF,
        state: 'running',
        runningSince: now,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoNothing()
      .run();
    return;
  }
  if (existing.machineId === machineId) {
    if (existing.state !== 'running') {
      db.update(computer)
        .set({ state: 'running', runningSince: now, updatedAt: now })
        .where(eq(computer.id, existing.id))
        .run();
    }
    return;
  }
  db.update(computer)
    .set({
      machineId,
      state: 'running',
      runningSince: now,
      screenGeneration: existing.screenGeneration + 1,
      controlHolder: 'none',
      controlLeaseId: null,
      controlLeaseExpiresAt: null,
      controlFence: existing.controlFence + 1,
      ...HANDOFF_CLEARED,
      updatedAt: now,
    })
    .where(eq(computer.id, existing.id))
    .run();
  clearAgentBrowserActivity(db, agentBrowserScopeKey(chiefId), hub);
}

/**
 * A runner lists the agent-browser sessions open on it (`capabilities.openBrowsers`); each of its `browser` computers
 * is running exactly while its session is listed. agent-browser closes an idle browser after an hour, so without this
 * a browser stayed `running` forever and the 电脑 tab kept opening a stream the runner could only answer with closed.
 * A browser the Coordinator is driving right now is open whatever the list says, since the runner may have taken it
 * before the browser launched. A runner that does not report the list (older than this) leaves its browsers as they
 * are. True when a state changed.
 */
export function syncAgentBrowserComputers(
  db: Db,
  machineId: string,
  openBrowsers: readonly string[] | undefined,
): boolean {
  if (openBrowsers === undefined) return false;
  const open = new Set(openBrowsers);
  const now = nowMs();
  let changed = false;
  const rows = db
    .select()
    .from(computer)
    .where(and(eq(computer.machineId, machineId), eq(computer.kind, 'browser')))
    .all();
  for (const row of rows) {
    const isOpen =
      open.has(agentBrowserSessionOfScreen(row.scopeKey)) ||
      readAgentBrowserActivity(db, row.scopeKey, machineId, now)?.inUse === true;
    const state = isOpen ? 'running' : 'stopped';
    if (row.state === state) continue;
    db.update(computer)
      .set({
        state,
        ...(state === 'running' ? { runningSince: now } : {}),
        updatedAt: now,
      })
      .where(eq(computer.id, row.id))
      .run();
    changed = true;
  }
  return changed;
}
