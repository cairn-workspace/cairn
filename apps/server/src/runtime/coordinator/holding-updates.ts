import type { HoldingUpdatesReason, HoldingUpdatesState } from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { databaseIdentity } from '../../db/identity.js';
import { chiefThread, coordinatorInput } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import { wakeCoordinator } from './coordinator-context.js';
import {
  classifyBatchItemsFromDb,
  emitHeldBatchThreadReports,
  formatHeldUpdatesSummary,
  type HeldWakeItem,
  type HoldingFlushReason,
} from './holding-updates-summary.js';
import { activeWatchTodoIds } from './watch-store.js';

export type {
  BatchSummaryItem,
  HeldWakeItem,
  HoldingFlushReason,
} from './holding-updates-summary.js';

/** 30-minute threshold for Rule 1 (unfocused >30m) and Rule 2 (continuously focused idle >30m). */
export const PRESENCE_AWAY_THRESHOLD_MS = 30 * 60_000;

/** 1-minute quiet window for background worker updates after the user posts a message. */
export const ACTIVE_CHAT_QUIET_WINDOW_MS = 60_000;

/** Max hold window while multiple concurrent workers are finishing. */
export const CONCURRENT_WORKERS_HOLD_CAP_MS = 60_000;

export type SmartPresenceRule =
  | 'initial'
  | 'focus_change'
  | 'rule1_refocus_after_30m'
  | 'rule2_focused_idle_30m'
  | 'rule3_user_message'
  | 'activity_resume';

export interface SmartPresenceTransition {
  readonly to: 'active' | 'away' | 'back';
  readonly rule: SmartPresenceRule;
  readonly at: number;
}

export interface SmartPresenceSnapshot {
  readonly status: 'active' | 'away';
  readonly focused: boolean;
  readonly unfocusedSince: number | null;
  readonly focusedSince: number | null;
  readonly lastActivityAt: number;
  readonly lastTransition: SmartPresenceTransition | null;
}

interface MutablePresenceState {
  status: 'active' | 'away';
  focused: boolean;
  unfocusedSince: number | null;
  focusedSince: number | null;
  lastActivityAt: number;
  lastSystemIdleSec: number | null;
  lastTransition: SmartPresenceTransition | null;
}

interface ThreadHoldingRecord {
  readonly threadId: string;
  readonly teamId: string;
  readonly userId: string;
  stepId: string;
  reason: HoldingUpdatesReason;
  heldSince: number;
  flushAt: number | null;
  entries: Map<string, HeldWakeItem>;
  timer: ReturnType<typeof setTimeout> | null;
  hub?: TeamStreamHub;
  convHub?: ConversationStreamHub;
  wakeMachine?: () => void;
}

interface FlushedBatchMeta {
  readonly stepId: string;
  readonly reason: HoldingFlushReason;
  readonly entries: readonly HeldWakeItem[];
}

interface HoldingDbState {
  readonly presenceByUserTeam: Map<string, MutablePresenceState>;
  readonly lastUserMessageByThread: Map<string, number>;
  readonly heldByThread: Map<string, ThreadHoldingRecord>;
  readonly flushedMetaByStep: Map<string, FlushedBatchMeta>;
  readonly voluntaryRewakeByThread: Map<string, ReturnType<typeof setTimeout>>;
}

const VOLUNTARY_HOLDING_REWAKE_MS = 90_000;

const stateByDb = new WeakMap<Db, HoldingDbState>();

function dbState(db: Db): HoldingDbState {
  const root = databaseIdentity(db);
  let state = stateByDb.get(root);
  if (state === undefined) {
    state = {
      presenceByUserTeam: new Map(),
      lastUserMessageByThread: new Map(),
      heldByThread: new Map(),
      flushedMetaByStep: new Map(),
      voluntaryRewakeByThread: new Map(),
    };
    stateByDb.set(root, state);
  }
  return state;
}

const userTeamKey = (userId: string, teamId: string): string => `${userId}\0${teamId}`;

export function cancelVoluntaryHoldingRewake(db: Db, threadId: string): boolean {
  const state = dbState(db);
  const timer = state.voluntaryRewakeByThread.get(threadId);
  if (timer === undefined) return false;
  clearTimeout(timer);
  state.voluntaryRewakeByThread.delete(threadId);
  return true;
}

export function scheduleVoluntaryHoldingRewake(
  db: Db,
  input: {
    readonly threadId: string;
    readonly turnId: string;
    readonly delayMs?: number;
    readonly evidence?: readonly string[];
    readonly now?: number;
  },
): {
  readonly scheduled: boolean;
  readonly rewakeAt: number | null;
  readonly stepId: string | null;
} {
  const state = dbState(db);
  const existingHeld = state.heldByThread.get(input.threadId);
  if (existingHeld !== undefined && existingHeld.timer !== null) {
    return { scheduled: false, rewakeAt: existingHeld.flushAt, stepId: existingHeld.stepId };
  }
  cancelVoluntaryHoldingRewake(db, input.threadId);
  const now = input.now ?? nowMs();
  const delayMs = Math.max(10, input.delayMs ?? VOLUNTARY_HOLDING_REWAKE_MS);
  const rewakeAt = now + delayMs;
  const stepId = `hold-rewake-${newRecordId()}`;
  const evidenceLines = (input.evidence ?? [])
    .map((line) => line.replace(/[\r\n]+/g, ' ').trim())
    .filter((line) => line.length > 0)
    .slice(0, 5);
  const content = [
    '[wake:wake] provenance=holding_updates:rewake',
    '[holding_updates:rewake]',
    'Earlier you deferred reporting with no_action_needed("holding_updates"). Check live task state now via tools and either deliver a concise consolidated summary via reply_to_owner, or call no_action_needed("holding_updates") only if sibling work is still genuinely in flight.',
    ...(evidenceLines.length > 0 ? [`Deferred note: ${evidenceLines.join('; ')}`] : []),
  ].join('\n');

  const timer = setTimeout(() => {
    state.voluntaryRewakeByThread.delete(input.threadId);
    try {
      const root = databaseIdentity(db);
      const threadRow = root
        .select({ id: chiefThread.id })
        .from(chiefThread)
        .where(and(eq(chiefThread.id, input.threadId), isNull(chiefThread.archivedAt)))
        .get();
      if (threadRow === undefined) return;
      const pending = root
        .select({ id: coordinatorInput.id })
        .from(coordinatorInput)
        .where(
          and(eq(coordinatorInput.threadId, input.threadId), eq(coordinatorInput.state, 'pending')),
        )
        .limit(1)
        .get();
      if (pending !== undefined) return;
      root
        .insert(coordinatorInput)
        .values({
          id: newRecordId(),
          threadId: input.threadId,
          stepId,
          kind: 'initial',
          ownerMessageIds: [],
          content,
          state: 'pending',
          createdAt: nowMs(),
        })
        .run();
      wakeCoordinator(input.threadId);
    } catch {
      // Safe no-op if database was already closed during shutdown/test teardown.
    }
  }, delayMs);
  timer.unref?.();
  state.voluntaryRewakeByThread.set(input.threadId, timer);
  return { scheduled: true, rewakeAt, stepId };
}

export function clearSmartPresenceAndHolding(db: Db): void {
  const state = dbState(db);
  for (const record of state.heldByThread.values()) {
    if (record.timer !== null) clearTimeout(record.timer);
  }
  for (const timer of state.voluntaryRewakeByThread.values()) {
    clearTimeout(timer);
  }
  state.voluntaryRewakeByThread.clear();
  state.heldByThread.clear();
  state.presenceByUserTeam.clear();
  state.lastUserMessageByThread.clear();
  state.flushedMetaByStep.clear();
}

function snapshotOf(entry: MutablePresenceState | undefined, now: number): SmartPresenceSnapshot {
  if (entry === undefined) {
    return {
      status: 'active',
      focused: true,
      unfocusedSince: null,
      focusedSince: null,
      lastActivityAt: now,
      lastTransition: null,
    };
  }
  const unfocusedAway =
    !entry.focused &&
    entry.unfocusedSince !== null &&
    now - entry.unfocusedSince >= PRESENCE_AWAY_THRESHOLD_MS;
  const focusedIdleAway =
    entry.focused &&
    entry.focusedSince !== null &&
    now - entry.focusedSince >= PRESENCE_AWAY_THRESHOLD_MS &&
    now - entry.lastActivityAt >= PRESENCE_AWAY_THRESHOLD_MS;
  return {
    status: entry.status === 'away' || unfocusedAway || focusedIdleAway ? 'away' : 'active',
    focused: entry.focused,
    unfocusedSince: entry.unfocusedSince,
    focusedSince: entry.focusedSince,
    lastActivityAt: entry.lastActivityAt,
    lastTransition: entry.lastTransition,
  };
}

export function evaluateSmartPresence(
  db: Db,
  userId: string,
  teamId: string,
  now = nowMs(),
): SmartPresenceSnapshot {
  return snapshotOf(dbState(db).presenceByUserTeam.get(userTeamKey(userId, teamId)), now);
}

export function activeChatQuietRemainingMs(db: Db, threadId: string, now = nowMs()): number {
  const lastAt = dbState(db).lastUserMessageByThread.get(threadId) ?? null;
  if (lastAt === null) return 0;
  const elapsed = now - lastAt;
  return elapsed >= 0 && elapsed < ACTIVE_CHAT_QUIET_WINDOW_MS
    ? ACTIVE_CHAT_QUIET_WINDOW_MS - elapsed
    : 0;
}

function flushHeldRecord(
  db: Db,
  record: ThreadHoldingRecord,
  flushReason: HoldingFlushReason,
  opts: { wakeNow?: boolean } = {},
): boolean {
  const state = dbState(db);
  if (state.heldByThread.get(record.threadId) !== record) return false;
  cancelVoluntaryHoldingRewake(db, record.threadId);
  if (record.timer !== null) {
    clearTimeout(record.timer);
    record.timer = null;
  }
  state.heldByThread.delete(record.threadId);
  const activeIds = activeWatchTodoIds(db, [...record.entries.keys()]);
  const entries = [...record.entries.values()].filter((entry) => activeIds.has(entry.todoId));
  const classifiedItems = classifyBatchItemsFromDb(db, record.threadId, entries);
  if (entries.length > 0 || classifiedItems.length > 0) {
    state.flushedMetaByStep.set(record.stepId, {
      stepId: record.stepId,
      reason: flushReason,
      entries,
    });
    emitHeldBatchThreadReports(db, {
      threadId: record.threadId,
      stepId: record.stepId,
      items: classifiedItems,
      ...(record.convHub !== undefined ? { convHub: record.convHub } : {}),
    });
  }
  const root = databaseIdentity(db);
  const threadRow = root
    .select({ activeRun: chiefThread.activeRun })
    .from(chiefThread)
    .where(eq(chiefThread.id, record.threadId))
    .get();
  if (
    threadRow?.activeRun !== null &&
    threadRow?.activeRun !== undefined &&
    typeof threadRow.activeRun === 'object' &&
    (threadRow.activeRun as { phase?: unknown }).phase === 'holding_updates'
  ) {
    root
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief' }, updatedAt: nowMs() })
      .where(eq(chiefThread.id, record.threadId))
      .run();
  }
  record.hub?.publish(record.teamId, () => ({ type: 'chief.updated' }));
  if (opts.wakeNow !== false) {
    record.wakeMachine?.();
    wakeCoordinator(record.threadId);
  }
  return true;
}

function flushAllHeldForUserTeam(
  db: Db,
  userId: string,
  teamId: string,
  flushReason: HoldingFlushReason,
  filterReason?: HoldingUpdatesReason,
  wakeNow = true,
): number {
  const targets = [...dbState(db).heldByThread.values()].filter(
    (rec) =>
      rec.userId === userId &&
      rec.teamId === teamId &&
      (filterReason === undefined || rec.reason === filterReason),
  );
  let flushed = 0;
  for (const target of targets) {
    if (flushHeldRecord(db, target, flushReason, { wakeNow })) flushed += 1;
  }
  return flushed;
}

export interface ObservePresenceInput {
  readonly userId: string;
  readonly teamId: string;
  readonly focused: boolean;
  readonly screenLocked: boolean;
  readonly systemIdleSec: number;
  readonly lastActivityAt?: number;
  readonly userActivity?: boolean;
  readonly now?: number;
}

/** Evaluate Rule 1 (unfocused >30m -> refocus = back) and Rule 2 (focused idle >30m -> away). */
export function observeClientPresenceForHolding(
  db: Db,
  input: ObservePresenceInput,
): { readonly status: 'active' | 'away'; readonly flushedCount: number } {
  const now = input.now ?? nowMs();
  const state = dbState(db);
  const key = userTeamKey(input.userId, input.teamId);
  const effectiveFocused = input.focused && !input.screenLocked;
  const existing = state.presenceByUserTeam.get(key);

  if (existing === undefined) {
    const initialActivity =
      input.lastActivityAt !== undefined
        ? Math.min(now, input.lastActivityAt)
        : Math.max(0, now - Math.floor(input.systemIdleSec * 1_000));
    state.presenceByUserTeam.set(key, {
      status: 'active',
      focused: effectiveFocused,
      unfocusedSince: effectiveFocused ? null : now,
      focusedSince: effectiveFocused ? now : null,
      lastActivityAt: initialActivity,
      lastSystemIdleSec: input.systemIdleSec,
      lastTransition: { to: 'active', rule: 'initial', at: now },
    });
    return { status: 'active', flushedCount: 0 };
  }

  let flushedCount = 0;
  const idleMs = Math.max(0, Math.floor(input.systemIdleSec * 1_000));
  const idleDropped =
    existing.lastSystemIdleSec !== null &&
    input.systemIdleSec < existing.lastSystemIdleSec &&
    idleMs < PRESENCE_AWAY_THRESHOLD_MS;
  const hasFreshActivity =
    input.userActivity === true ||
    (input.lastActivityAt !== undefined && input.lastActivityAt > existing.lastActivityAt) ||
    idleDropped;

  if (effectiveFocused) {
    if (!existing.focused) {
      const unfocusedDuration =
        existing.unfocusedSince !== null ? now - existing.unfocusedSince : 0;
      const wasAway = existing.status === 'away' || unfocusedDuration >= PRESENCE_AWAY_THRESHOLD_MS;
      existing.focused = true;
      existing.unfocusedSince = null;
      existing.focusedSince = now;
      existing.lastActivityAt = now;
      existing.lastSystemIdleSec = input.systemIdleSec;
      existing.status = 'active';
      if (wasAway) {
        existing.lastTransition = { to: 'back', rule: 'rule1_refocus_after_30m', at: now };
        flushedCount = flushAllHeldForUserTeam(db, input.userId, input.teamId, 'presence_back');
      } else {
        existing.lastTransition = { to: 'active', rule: 'focus_change', at: now };
      }
      return { status: existing.status, flushedCount };
    }

    if (existing.focusedSince === null) existing.focusedSince = now;
    if (hasFreshActivity) {
      existing.lastActivityAt =
        input.lastActivityAt !== undefined ? Math.min(now, input.lastActivityAt) : now;
    }
    existing.lastSystemIdleSec = input.systemIdleSec;

    const focusedDuration = now - existing.focusedSince;
    const inactivityDuration = Math.max(now - existing.lastActivityAt, idleMs);

    if (existing.status === 'away') {
      if (hasFreshActivity && idleMs < PRESENCE_AWAY_THRESHOLD_MS) {
        existing.status = 'active';
        existing.focusedSince = now;
        existing.lastActivityAt = now;
        existing.lastTransition = { to: 'back', rule: 'activity_resume', at: now };
        flushedCount = flushAllHeldForUserTeam(db, input.userId, input.teamId, 'presence_back');
      }
      return { status: existing.status, flushedCount };
    }

    if (
      focusedDuration >= PRESENCE_AWAY_THRESHOLD_MS &&
      inactivityDuration >= PRESENCE_AWAY_THRESHOLD_MS
    ) {
      existing.status = 'away';
      existing.lastTransition = { to: 'away', rule: 'rule2_focused_idle_30m', at: now };
      flushedCount = flushAllHeldForUserTeam(db, input.userId, input.teamId, 'away_threshold');
    }
    return { status: existing.status, flushedCount };
  }

  if (existing.focused) {
    existing.focused = false;
    existing.unfocusedSince = now;
    existing.focusedSince = null;
    existing.lastTransition = { to: 'active', rule: 'focus_change', at: now };
  } else if (
    existing.unfocusedSince !== null &&
    now - existing.unfocusedSince >= PRESENCE_AWAY_THRESHOLD_MS
  ) {
    existing.status = 'away';
  }
  existing.lastSystemIdleSec = input.systemIdleSec;
  return { status: snapshotOf(existing, now).status, flushedCount };
}

/** Rule 3: Any user message marks user back immediately and starts the 1-minute quiet window. */
export function recordUserMessagePresence(
  db: Db,
  input: {
    readonly userId: string;
    readonly teamId: string;
    readonly threadId: string;
    readonly now?: number;
  },
): { readonly wasAway: boolean; readonly releasedAwayHold: boolean } {
  const now = input.now ?? nowMs();
  const state = dbState(db);
  cancelVoluntaryHoldingRewake(db, input.threadId);
  state.lastUserMessageByThread.set(input.threadId, now);

  const key = userTeamKey(input.userId, input.teamId);
  const existing = state.presenceByUserTeam.get(key);
  const wasAway =
    existing !== undefined && (snapshotOf(existing, now).status === 'away' || !existing.focused);

  state.presenceByUserTeam.set(key, {
    status: 'active',
    focused: true,
    unfocusedSince: null,
    focusedSince: existing?.focusedSince ?? now,
    lastActivityAt: now,
    lastSystemIdleSec: 0,
    lastTransition: { to: 'back', rule: 'rule3_user_message', at: now },
  });

  const released =
    flushAllHeldForUserTeam(db, input.userId, input.teamId, 'presence_back', 'away', false) > 0;
  return { wasAway, releasedAwayHold: released };
}

export function sweepSmartPresenceAwayThresholds(db: Db, now = nowMs()): number {
  let totalFlushed = 0;
  for (const [key, entry] of dbState(db).presenceByUserTeam) {
    if (entry.status === 'away') continue;
    if (
      entry.focused &&
      entry.focusedSince !== null &&
      now - entry.focusedSince >= PRESENCE_AWAY_THRESHOLD_MS &&
      now - entry.lastActivityAt >= PRESENCE_AWAY_THRESHOLD_MS
    ) {
      const [userId, teamId] = key.split('\0');
      entry.status = 'away';
      entry.lastTransition = { to: 'away', rule: 'rule2_focused_idle_30m', at: now };
      if (userId !== undefined && teamId !== undefined) {
        totalFlushed += flushAllHeldForUserTeam(db, userId, teamId, 'away_threshold');
      }
    }
  }
  return totalFlushed;
}

export function registerHeldWorkerWake(
  db: Db,
  input: {
    readonly threadId: string;
    readonly teamId: string;
    readonly userId: string;
    readonly stepId: string;
    readonly reason: HoldingUpdatesReason;
    readonly item: HeldWakeItem;
    readonly delayMs: number | null;
    readonly now?: number;
    readonly hub?: TeamStreamHub;
    readonly convHub?: ConversationStreamHub;
    readonly wakeMachine?: () => void;
  },
): { readonly flushAt: number | null; readonly heldCount: number } {
  const now = input.now ?? nowMs();
  const state = dbState(db);
  let record = state.heldByThread.get(input.threadId);
  if (record === undefined || record.stepId !== input.stepId) {
    if (record?.timer !== null && record?.timer !== undefined) clearTimeout(record.timer);
    record = {
      threadId: input.threadId,
      teamId: input.teamId,
      userId: input.userId,
      stepId: input.stepId,
      reason: input.reason,
      heldSince: now,
      flushAt: input.delayMs === null ? null : now + input.delayMs,
      entries: new Map(),
      timer: null,
      ...(input.hub !== undefined ? { hub: input.hub } : {}),
      ...(input.convHub !== undefined ? { convHub: input.convHub } : {}),
      ...(input.wakeMachine !== undefined ? { wakeMachine: input.wakeMachine } : {}),
    };
    state.heldByThread.set(input.threadId, record);
  } else {
    record.reason = input.reason;
    if (input.hub !== undefined) record.hub = input.hub;
    if (input.convHub !== undefined) record.convHub = input.convHub;
    if (input.wakeMachine !== undefined) record.wakeMachine = input.wakeMachine;
    if (input.delayMs === null) {
      record.flushAt = null;
      if (record.timer !== null) {
        clearTimeout(record.timer);
        record.timer = null;
      }
    } else {
      const cap = record.heldSince + CONCURRENT_WORKERS_HOLD_CAP_MS;
      const candidate = now + input.delayMs;
      record.flushAt =
        record.flushAt === null
          ? Math.min(candidate, cap)
          : Math.min(record.flushAt, candidate, cap);
    }
  }

  record.entries.set(input.item.todoId, {
    ...input.item,
    receivedAt: input.item.receivedAt ?? now,
  });
  if (record.flushAt !== null && record.timer === null) {
    const waitMs = Math.max(1, record.flushAt - now);
    const activeRecord = record;
    const flushReason: HoldingFlushReason =
      activeRecord.reason === 'active_chat' ? 'active_chat_quiet' : 'concurrent_batch';
    const timer = setTimeout(() => {
      activeRecord.timer = null;
      flushHeldRecord(db, activeRecord, flushReason);
    }, waitMs);
    timer.unref?.();
    activeRecord.timer = timer;
  }

  record.hub?.publish(record.teamId, () => ({ type: 'chief.updated' }));
  return { flushAt: record.flushAt, heldCount: record.entries.size };
}

export function flushHeldUpdatesNow(
  deps: {
    db: Db;
    hub?: TeamStreamHub;
    convHub?: ConversationStreamHub;
    machineHub?: { wake(teamId: string): void };
  },
  threadId: string,
  reason: HoldingFlushReason = 'manual',
): boolean {
  const record = dbState(deps.db).heldByThread.get(threadId);
  if (record === undefined) return false;
  if (deps.hub !== undefined) record.hub = deps.hub;
  if (deps.convHub !== undefined) record.convHub = deps.convHub;
  if (deps.machineHub !== undefined) {
    const { teamId } = record;
    const hub = deps.machineHub;
    record.wakeMachine = () => hub.wake(teamId);
  }
  return flushHeldRecord(deps.db, record, reason);
}

export function isStepHeldBySmartBatch(
  db: Db,
  threadId: string,
  stepId: string,
  now = nowMs(),
): boolean {
  const record = dbState(db).heldByThread.get(threadId);
  if (record === undefined || record.stepId !== stepId) return false;
  if (record.flushAt === null) return true;
  if (now < record.flushAt) return true;
  const flushReason: HoldingFlushReason =
    record.reason === 'active_chat' ? 'active_chat_quiet' : 'concurrent_batch';
  flushHeldRecord(db, record, flushReason, { wakeNow: false });
  return false;
}

export function enrichFlushedWakePrompt(
  db: Db,
  threadId: string,
  stepId: string,
  prompt: string,
): string {
  const state = dbState(db);
  const meta = state.flushedMetaByStep.get(stepId);
  if (meta === undefined) return prompt;
  state.flushedMetaByStep.delete(stepId);
  const items = classifyBatchItemsFromDb(db, threadId, meta.entries);
  return items.length === 0
    ? prompt
    : `${formatHeldUpdatesSummary({ reason: meta.reason, items })}\n\n${prompt}`;
}

export function getThreadHoldingUpdates(
  db: Db,
  threadId: string,
  now = nowMs(),
): HoldingUpdatesState | null {
  const state = dbState(db);
  const record = state.heldByThread.get(threadId);
  if (record === undefined) return null;
  const stillPending =
    databaseIdentity(db)
      .select({ id: coordinatorInput.id })
      .from(coordinatorInput)
      .where(
        and(
          eq(coordinatorInput.threadId, threadId),
          eq(coordinatorInput.stepId, record.stepId),
          eq(coordinatorInput.state, 'pending'),
        ),
      )
      .limit(1)
      .get() !== undefined;
  if (!stillPending) {
    if (record.timer !== null) clearTimeout(record.timer);
    state.heldByThread.delete(threadId);
    return null;
  }
  const activeIds = activeWatchTodoIds(db, [...record.entries.keys()]);
  for (const todoId of [...record.entries.keys()]) {
    if (!activeIds.has(todoId)) record.entries.delete(todoId);
  }
  if (record.entries.size === 0) {
    if (record.timer !== null) clearTimeout(record.timer);
    state.heldByThread.delete(threadId);
    return null;
  }
  const entries = [...record.entries.values()];
  const items = classifyBatchItemsFromDb(db, threadId, entries);
  const titleById = new Map(items.map((item) => [item.todoId, item.title]));
  const presence = evaluateSmartPresence(db, record.userId, record.teamId, now);
  const events = entries.map((entry) => ({
    todoId: entry.todoId,
    title: titleById.get(entry.todoId) ?? entry.title ?? entry.todoId,
    status: entry.status,
    ...(entry.detail !== undefined ? { detail: entry.detail } : {}),
    receivedAt: entry.receivedAt ?? record.heldSince,
  }));
  return {
    heldCount: entries.length,
    todoIds: entries.map((entry) => entry.todoId),
    doneCount: items.filter((i) => i.group === 'done').length,
    failedCount: items.filter((i) => i.group === 'failed').length,
    stillWorkingCount: items.filter((i) => i.group === 'still_working').length,
    needsYouCount: items.filter((i) => i.group === 'needs_you').length,
    reason: record.reason,
    heldSince: record.heldSince,
    flushAt: record.flushAt,
    presence: presence.status,
    ...(presence.lastTransition ? { presenceRule: presence.lastTransition.rule } : {}),
    events,
  };
}

export function dropHeldUpdatesForTodos(db: Db, todoIds: readonly string[]): void {
  const drop = new Set(todoIds.filter((id) => id !== ''));
  if (drop.size === 0) return;
  const state = dbState(db);
  for (const [threadId, record] of [...state.heldByThread.entries()]) {
    let changed = false;
    for (const todoId of drop) {
      if (record.entries.delete(todoId)) changed = true;
    }
    if (!changed) continue;
    if (record.entries.size === 0) {
      if (record.timer !== null) clearTimeout(record.timer);
      state.heldByThread.delete(threadId);
    }
    record.hub?.publish(record.teamId, () => ({ type: 'chief.updated' }));
  }
}
