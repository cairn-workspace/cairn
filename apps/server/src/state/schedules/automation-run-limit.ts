import {
  chiefAutomationThreadId,
  type ServerNotice,
  serverNotice,
  type UserRecord,
} from '@cairn/shared';
import { and, desc, eq, gte, isNotNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  schedule,
  session,
  todo,
} from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { signalCoordinator } from '../../services/coordinator/coordinator-signal.js';
import {
  type ChiefTurnDeps,
  liveChiefSteps,
  settleChiefActiveRun,
} from '../../services/coordinator/coordinator-turns.js';
import type { BuildDeps } from '../../services/tasks/build-core.js';
import { stopOarWorker } from '../../services/tasks/build-stop.js';
import {
  type OarSessionControlDeps,
  workerSessionForTodo,
} from '../../services/tasks/queued-send.js';
import type { ScheduleDeps } from './schedule-cadence.js';
import { notifyScheduleTarget } from './schedule-history.js';

export type AutomationRunLimitDeps = ScheduleDeps &
  ChiefTurnDeps &
  Pick<BuildDeps, 'db' | 'convHub' | 'oarWorkers'> &
  OarSessionControlDeps & {
    user: UserRecord;
  };

export function formatRunLimitDuration(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1_000));
  const hours = Math.floor(totalSeconds / 3_600);
  const minutes = Math.floor((totalSeconds % 3_600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0 && minutes > 0) return `${hours}h ${minutes}m`;
  if (hours > 0) return `${hours}h`;
  if (minutes > 0 && seconds > 0) return `${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m`;
  return `${seconds}s`;
}

export function formatScheduleRunLimitNotice(maxRunMs: number): ServerNotice {
  return serverNotice('schedule_run_limit_reached', { limit: formatRunLimitDuration(maxRunMs) });
}

function resolveAutomationRunThreadId(db: Db, scheduleId: string, chiefThreadId: string): string {
  const autoThreadId = chiefAutomationThreadId(scheduleId);
  const autoRow = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(eq(chiefThread.id, autoThreadId))
    .get();
  return autoRow ? autoRow.id : chiefThreadId;
}

function stopAutomationChiefThread(
  deps: AutomationRunLimitDeps,
  teamId: string,
  runThreadId: string,
): void {
  const threadRow = deps.db
    .select({ id: chiefThread.id, activeRun: chiefThread.activeRun })
    .from(chiefThread)
    .where(eq(chiefThread.id, runThreadId))
    .get();
  const hasLiveStep = liveChiefSteps(deps.db, runThreadId).length > 0;
  if (!threadRow || (threadRow.activeRun === null && !hasLiveStep)) return;

  signalCoordinator(runThreadId, 'stop');
  if (!deps.isCoordinatorThreadActive?.(runThreadId)) {
    deps.db
      .update(coordinatorInput)
      .set({ state: 'released' })
      .where(and(eq(coordinatorInput.threadId, runThreadId), eq(coordinatorInput.state, 'pending')))
      .run();
    settleChiefActiveRun(deps.db, runThreadId);
    deps.hub?.publish(teamId, () => ({ type: 'chief.updated' }));
  }
}

function extractPartialAssistantSnippet(
  db: Db,
  threadId: string,
  startedAt: number,
): string | null {
  const msg = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'assistant'),
        gte(chiefMessage.createdAt, startedAt),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .limit(1)
    .get();
  if (!msg) return null;
  const text = typeof msg.content === 'string' ? msg.content.trim() : '';
  return text.length > 0 ? text.slice(0, 240) : null;
}

function markScheduleStoppedByLimit(db: Db, scheduleId: string, maxRunMs: number): boolean {
  const reason = `Stopped after reaching the ${formatRunLimitDuration(maxRunMs)} run limit.`;
  const updated = db
    .update(schedule)
    .set({
      lastRunStatus: 'stopped_limit',
      lastRunError: reason,
      retryNotBefore: null,
    })
    .where(and(eq(schedule.id, scheduleId), eq(schedule.lastRunStatus, 'started')))
    .run();
  return updated.changes > 0;
}

export function sweepOverlongAutomationRuns(
  deps: AutomationRunLimitDeps,
  now: number = nowMs(),
  sleptSince: (from: number) => number = () => 0,
): number {
  const rows = deps.db
    .select()
    .from(schedule)
    .where(
      and(
        isNotNull(schedule.maxRunMs),
        eq(schedule.lastRunStatus, 'started'),
        isNotNull(schedule.lastRunAt),
      ),
    )
    .all();

  let stopped = 0;
  for (const row of rows) {
    const maxRunMs = row.maxRunMs;
    const startedAt = row.lastRunAt;
    if (maxRunMs === null || startedAt === null) continue;
    const awakeMs = now - startedAt - sleptSince(startedAt);
    if (awakeMs < maxRunMs) continue;

    if (row.chiefThreadId !== null) {
      const runThreadId = resolveAutomationRunThreadId(deps.db, row.id, row.chiefThreadId);
      stopAutomationChiefThread(deps, row.teamId, runThreadId);
      if (!markScheduleStoppedByLimit(deps.db, row.id, maxRunMs)) continue;
      const snippet = extractPartialAssistantSnippet(deps.db, runThreadId, startedAt);
      notifyScheduleTarget(deps, row, formatScheduleRunLimitNotice(maxRunMs), snippet);
      stopped += 1;
      continue;
    }

    if (row.todoId !== null) {
      const sessionByStep =
        row.lastRunStepId !== null
          ? deps.db.select().from(session).where(eq(session.id, row.lastRunStepId)).get()
          : undefined;
      const todoRow = deps.db
        .select({ latestBuildId: todo.latestBuildId })
        .from(todo)
        .where(eq(todo.id, row.todoId))
        .get();
      const workerSession =
        sessionByStep ?? (todoRow ? workerSessionForTodo(deps.db, todoRow) : undefined);
      if (workerSession) {
        stopOarWorker(
          deps,
          workerSession,
          `Automation run reached its ${formatRunLimitDuration(maxRunMs)} limit`,
        );
      }
      if (!markScheduleStoppedByLimit(deps.db, row.id, maxRunMs)) continue;
      notifyScheduleTarget(deps, row, formatScheduleRunLimitNotice(maxRunMs), null);
      stopped += 1;
    }
  }
  return stopped;
}
