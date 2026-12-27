import { and, eq, isNotNull, isNull, like, lte, or } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { type CommitEffects, runAfterCommit } from '../../db/commit-effects.js';
import { databaseIdentity } from '../../db/identity.js';
import { automationRun, build, dueEvent, project, schedule, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { projectOfTodo } from '../projects/git.js';
import {
  automationTriggerKey,
  clearManualTriggerKeySql,
  evaluateAutomationIngress,
  MANUAL_TRIGGER_KEY_PREFIX,
} from './automation-pipeline.js';

import {
  computeNextRunAt,
  isRecurring,
  type ScheduleDeps,
  type ScheduledStepRef,
  type ScheduleRow,
} from './schedule-cadence.js';

export function dueSchedules(deps: ScheduleDeps, nowMsValue: number): ScheduleRow[] {
  return deps.db
    .select({ schedule })
    .from(schedule)
    .leftJoin(project, eq(project.id, schedule.projectId))
    .where(
      and(
        eq(schedule.enabled, true),
        isNotNull(schedule.nextRunAt),
        lte(schedule.nextRunAt, nowMsValue),
        or(isNull(schedule.retryNotBefore), lte(schedule.retryNotBefore, nowMsValue)),
        isNull(project.archivedAt),
      ),
    )
    .all()
    .map((r) => r.schedule);
}

const scheduleClocks = new WeakMap<Db, () => void>();

export function setScheduleClockListener(db: Db, listener: (() => void) | null): void {
  if (listener === null) scheduleClocks.delete(databaseIdentity(db));
  else scheduleClocks.set(databaseIdentity(db), listener);
}

export function notifyScheduleClock(db: Db, effects: CommitEffects = {}): void {
  runAfterCommit(effects, 'notifyScheduleClock', () =>
    scheduleClocks.get(databaseIdentity(db))?.(),
  );
}

export function clearScheduleDueEvent(db: Db, id: string): void {
  db.delete(dueEvent)
    .where(eq(dueEvent.id, `schedule:${id}`))
    .run();
}

export function wakeDeferredChiefSchedules(db: Db, threadId: string): void {
  const now = nowMs();
  const waiting = db
    .select({ id: schedule.id })
    .from(schedule)
    .where(
      and(
        eq(schedule.chiefThreadId, threadId),
        eq(schedule.enabled, true),
        isNull(schedule.pausedReason),
        isNotNull(schedule.nextRunAt),
        lte(schedule.nextRunAt, now),
      ),
    )
    .all();
  if (waiting.length === 0) return;
  for (const row of waiting) {
    clearScheduleDueEvent(db, row.id);
  }
  notifyScheduleClock(db);
}

export function clearManualTriggerKey(
  deps: ScheduleDeps,
  id: string,
  triggerKey: string | null | undefined,
): void {
  if (triggerKey?.startsWith(MANUAL_TRIGGER_KEY_PREFIX) !== true) return;
  deps.db
    .update(schedule)
    .set({ lastTriggerKey: null })
    .where(and(eq(schedule.id, id), eq(schedule.lastTriggerKey, triggerKey)))
    .run();
}

export function repairStuckManualTriggerKeys(db: Db): number {
  const rows = db
    .select({ id: schedule.id, triggerKey: schedule.lastTriggerKey })
    .from(schedule)
    .where(like(schedule.lastTriggerKey, `${MANUAL_TRIGGER_KEY_PREFIX}%`))
    .all();
  let repaired = 0;
  for (const row of rows) {
    if (row.triggerKey === null) continue;
    const consumed = db
      .select({ id: automationRun.id })
      .from(automationRun)
      .where(
        and(eq(automationRun.scheduleId, row.id), eq(automationRun.triggerKey, row.triggerKey)),
      )
      .get();
    if (consumed === undefined) continue;
    db.update(schedule)
      .set({ lastTriggerKey: null })
      .where(and(eq(schedule.id, row.id), eq(schedule.lastTriggerKey, row.triggerKey)))
      .run();
    repaired += 1;
  }
  return repaired;
}

export function updateNextRunAt(deps: ScheduleDeps, id: string, nextRunAt: number | null): void {
  deps.db.update(schedule).set({ nextRunAt }).where(eq(schedule.id, id)).run();
  notifyScheduleClock(deps.db, deps);
}

export function updateNextRunAtIfUnmoved(
  deps: ScheduleDeps,
  id: string,
  expected: number | null,
  nextRunAt: number | null,
  opts?: { disable?: boolean },
): boolean {
  const result = deps.db
    .update(schedule)
    .set({ nextRunAt, ...(opts?.disable ? { enabled: false } : {}) })
    .where(
      and(
        eq(schedule.id, id),
        eq(schedule.enabled, true),
        expected === null ? isNull(schedule.nextRunAt) : eq(schedule.nextRunAt, expected),
      ),
    )
    .run();
  notifyScheduleClock(deps.db, deps);
  return result.changes > 0;
}

export function pauseSchedule(
  deps: ScheduleDeps,
  id: string,
  reason: string,
  expectedStepId?: string,
): void {
  deps.db
    .update(schedule)
    .set({
      enabled: false,
      nextRunAt: null,
      retryNotBefore: null,
      pausedReason: reason,
      lastTriggerKey: clearManualTriggerKeySql(),
    })
    .where(
      expectedStepId === undefined
        ? eq(schedule.id, id)
        : and(eq(schedule.id, id), eq(schedule.lastRunStepId, expectedStepId)),
    )
    .run();
  notifyScheduleClock(deps.db, deps);
}

export const ARCHIVED_SCHEDULE_PAUSE_REASON = 'Task archived';

export function pauseTodoSchedule(deps: ScheduleDeps, todoId: string, reason: string): void {
  deps.db
    .update(schedule)
    .set({
      enabled: false,
      nextRunAt: null,
      retryNotBefore: null,
      pausedReason: reason,
      lastTriggerKey: clearManualTriggerKeySql(),
    })
    .where(eq(schedule.todoId, todoId))
    .run();
  notifyScheduleClock(deps.db, deps);
}

export const MISSED_RUN_WINDOW_MS = 12 * 60 * 60_000;

export function applyMissedRunWindow(deps: ScheduleDeps, row: ScheduleRow, now: number): boolean {
  if (row.nextRunAt === null) return false;
  const armedAt = Math.max(row.nextRunAt, row.createdAt ?? row.nextRunAt);
  if (now - armedAt <= (row.missedRunWindowMs ?? MISSED_RUN_WINDOW_MS)) return false;
  let nextRunAt: number | null = null;
  if (isRecurring(row.kind)) {
    try {
      nextRunAt = computeNextRunAt(row.kind, row.at, row.tz, now, row.cron);
    } catch (err) {
      pauseSchedule(deps, row.id, err instanceof Error ? err.message : String(err));
      return true;
    }
  }
  deps.db
    .update(schedule)
    .set({
      lastRunStatus: 'skipped',
      lastRunError: 'missed the run window',
      retryNotBefore: null,
    })
    .where(eq(schedule.id, row.id))
    .run();
  clearManualTriggerKey(deps, row.id, row.lastTriggerKey);
  updateNextRunAtIfUnmoved(deps, row.id, row.nextRunAt, nextRunAt);
  return true;
}

export function dispatchEventScheduleClaims(
  deps: ScheduleDeps,
  stepRow: ScheduledStepRef,
  causedByAutomationId?: string,
): void {
  const buildRow = deps.db.select().from(build).where(eq(build.id, stepRow.buildId)).get();
  if (buildRow === undefined) return;
  const todoRow = deps.db.select().from(todo).where(eq(todo.id, buildRow.todoId)).get();
  if (todoRow === undefined || todoRow.archivedAt !== null) return;
  if (todoRow.latestBuildId !== buildRow.id) return;
  const projectRow = projectOfTodo(deps.db, todoRow);
  if (projectRow === undefined || projectRow.archivedAt !== null) return;

  const candidates = deps.db
    .select()
    .from(schedule)
    .where(
      and(
        eq(schedule.todoId, todoRow.id),
        eq(schedule.kind, 'event'),
        eq(schedule.enabled, true),
        isNull(schedule.nextRunAt),
      ),
    )
    .all();
  if (candidates.length === 0) return;
  const now = nowMs();
  const payload = {
    topic: 'todo.build.completed',
    todoId: todoRow.id,
    projectId: projectRow.id,
    buildId: buildRow.id,
    stepId: stepRow.id,
    status: 'completed',
  };
  for (const row of candidates) {
    if (row.triggerSpec?.topic !== 'todo.build.completed') continue;
    const triggerKey = automationTriggerKey({
      triggerKind: 'event',
      deliveryId: buildRow.id,
      payload,
    });
    const decision = evaluateAutomationIngress(deps.db, row, {
      triggerKind: 'event',
      triggerKey,
      causedByAutomationId,
      payload,
      now,
    });
    if (decision !== 'accept') continue;
    deps.db.transaction((tx) => {
      tx.update(schedule)
        .set({ nextRunAt: now, retryNotBefore: null, lastTriggerKey: triggerKey })
        .where(eq(schedule.id, row.id))
        .run();
      clearScheduleDueEvent(tx, row.id);
    });
    notifyScheduleClock(deps.db, deps);
  }
}
