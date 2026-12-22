import type { UserRecord } from '@cairn/shared';
import {
  AUTOMATION_PAUSE_AFTER_CONSECUTIVE_FAILURES,
  classifyStepFailure,
  isProviderOutage,
  type ServerNotice,
  serverNotice,
} from '@cairn/shared';
import { and, desc, eq, like, ne, not, notInArray, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { databaseIdentity } from '../../db/identity.js';
import {
  automationRun,
  build,
  chiefMessage,
  chiefThread,
  message,
  schedule,
  todo,
} from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { notifyScheduleRun } from '../notifications/notifications.js';
import {
  clearManualTriggerKeySql,
  MANUAL_TRIGGER_KEY_PREFIX,
  settleAutomationRun,
} from './automation-pipeline.js';

export { clearManualTriggerKeySql, MANUAL_TRIGGER_KEY_PREFIX };

import {
  isTriggerKind,
  type ScheduleDeps,
  type ScheduledStepRef,
  type ScheduleRow,
} from './schedule-cadence.js';
import { dispatchEventScheduleClaims, notifyScheduleClock } from './schedule-dispatch.js';

export function workerScheduleRunHistory(
  deps: ScheduleDeps,
  todoId: string,
): { lastRunAt: number | null } {
  const legacy = deps.db
    .select({ createdAt: build.createdAt })
    .from(build)
    .where(and(eq(build.todoId, todoId), eq(build.triggerSource, 'schedule')))
    .orderBy(desc(build.createdAt), desc(build.id))
    .limit(1)
    .get();
  return { lastRunAt: legacy?.createdAt ?? null };
}

export function scheduleFailureIsTransient(reason: string): boolean {
  return (
    ['network', 'capacity', 'quota'].includes(classifyStepFailure(reason)) ||
    isProviderOutage(reason) ||
    /^Could not read PR #/.test(reason)
  );
}

export const DISPATCH_CIRCUIT_BREAK_FAILURES = AUTOMATION_PAUSE_AFTER_CONSECUTIVE_FAILURES;

export const SCHEDULE_FAILURE_RETRY_BACKOFF_MS = 5 * 60_000;

export function recordScheduleFailure(
  deps: ScheduleDeps & { user?: UserRecord },
  id: string,
  reason: string,
  at = nowMs(),
  expectedStepId?: string,
): { paused: boolean; consecutiveFailures: number } {
  const existing = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  if (!existing) return { paused: false, consecutiveFailures: 0 };
  if (expectedStepId !== undefined && existing.lastRunStepId !== expectedStepId) {
    return { paused: false, consecutiveFailures: existing.consecutiveFailures };
  }
  const transient = scheduleFailureIsTransient(reason);
  const consecutiveFailures = existing.consecutiveFailures + 1;
  const alreadyDisabled = !existing.enabled;
  const paused = !alreadyDisabled && consecutiveFailures >= DISPATCH_CIRCUIT_BREAK_FAILURES;
  const retryNotBefore = alreadyDisabled || paused ? null : at + SCHEDULE_FAILURE_RETRY_BACKOFF_MS;
  const guard =
    expectedStepId === undefined
      ? eq(schedule.id, id)
      : and(eq(schedule.id, id), eq(schedule.lastRunStepId, expectedStepId));
  deps.db
    .update(schedule)
    .set({
      lastRunStatus: 'failed',
      lastRunError: reason,
      retryNotBefore,
      consecutiveFailures,
      retryCount: transient ? existing.retryCount + 1 : existing.retryCount,
      ...(alreadyDisabled
        ? {
            nextRunAt: null,
          }
        : paused
          ? {
              enabled: false,
              nextRunAt: null,
              pausedReason: 'retry_cap',
            }
          : isTriggerKind(existing.kind)
            ? {}
            : {
                nextRunAt:
                  existing.nextRunAt === null
                    ? retryNotBefore
                    : Math.min(existing.nextRunAt, retryNotBefore ?? existing.nextRunAt),
              }),
    })
    .where(guard)
    .run();
  if (paused) {
    const failedRun = deps.db
      .select()
      .from(automationRun)
      .where(
        expectedStepId !== undefined
          ? and(eq(automationRun.scheduleId, id), eq(automationRun.sessionId, expectedStepId))
          : and(eq(automationRun.scheduleId, id), ne(automationRun.status, 'skipped_running')),
      )
      .orderBy(desc(automationRun.createdAt), desc(automationRun.id))
      .limit(1)
      .get();
    if (failedRun !== undefined) {
      deps.db
        .update(automationRun)
        .set({ status: 'paused_retry_cap', finishedAt: failedRun.finishedAt ?? at })
        .where(eq(automationRun.id, failedRun.id))
        .run();
    }
  }
  if (deps.user !== undefined) {
    const notice = paused
      ? formatScheduleFailureNotice(
          `Schedule paused after ${DISPATCH_CIRCUIT_BREAK_FAILURES} consecutive failures: ${reason}`,
          true,
        )
      : formatScheduleFailureNotice(reason, false);
    notifyScheduleTarget(deps as ScheduleDeps & { user: UserRecord }, existing, notice);
  }
  notifyScheduleClock(deps.db, deps);
  return { paused, consecutiveFailures };
}

const FINISHED_RUN_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'skipped',
  'stopped',
  'no_update',
]);

const deliveredScheduleSteps = new WeakMap<Db, Set<string>>();

function deliveredSet(db: Db): Set<string> {
  const key = databaseIdentity(db);
  let set = deliveredScheduleSteps.get(key);
  if (set === undefined) {
    set = new Set();
    deliveredScheduleSteps.set(key, set);
  }
  return set;
}

export function recordScheduledDelivery(db: Db, stepId: string | undefined): void {
  if (stepId === undefined || stepId === '') return;
  deliveredSet(db).add(stepId);
}

export interface QuietScheduledTurnSet {
  stepIds: Set<string>;
  messageIds: Set<string>;
}

export function quietScheduledTurns(db: Db, threadId: string): QuietScheduledTurnSet {
  const rows = db
    .select({
      sessionId: automationRun.sessionId,
      scheduleStepId: schedule.lastRunStepId,
    })
    .from(automationRun)
    .innerJoin(schedule, eq(automationRun.scheduleId, schedule.id))
    .where(and(eq(schedule.chiefThreadId, threadId), eq(automationRun.status, 'no_update')))
    .all();
  const stepIds = new Set<string>();
  for (const row of rows) {
    if (row.sessionId !== null) stepIds.add(row.sessionId);
    if (row.scheduleStepId !== null) stepIds.add(row.scheduleStepId);
  }
  return { stepIds, messageIds: new Set<string>() };
}

export function quietChiefMessageSql(quiet: QuietScheduledTurnSet): SQL | undefined {
  if (quiet.stepIds.size === 0) return undefined;
  const parts: SQL[] = [];
  if (quiet.messageIds.size > 0) {
    parts.push(notInArray(chiefMessage.id, [...quiet.messageIds]));
  }
  for (const stepId of quiet.stepIds) {
    parts.push(not(like(chiefMessage.id, `${stepId}-%`)));
  }
  const stepIds = [...quiet.stepIds];
  const placeholders = sql.join(
    stepIds.map((id) => sql`${id}`),
    sql`, `,
  );
  parts.push(
    sql`(${chiefMessage.fileSource} is null or not json_valid(${chiefMessage.fileSource}) or json_extract(${chiefMessage.fileSource}, '$.stepId') is null or json_extract(${chiefMessage.fileSource}, '$.stepId') not in (${placeholders}))`,
  );
  return and(...parts);
}

function settleScheduledStepOutcome(
  db: Db,
  stepRow: ScheduledStepRef,
  status: 'completed' | 'stopped' | 'no_update',
): void {
  const row = db.select().from(schedule).where(eq(schedule.lastRunStepId, stepRow.id)).get();
  if (!row || FINISHED_RUN_STATUSES.has(row.lastRunStatus ?? '')) return;
  db.update(schedule)
    .set({ lastRunStatus: status, lastRunError: null, retryNotBefore: null })
    .where(and(eq(schedule.id, row.id), eq(schedule.lastRunStepId, stepRow.id)))
    .run();
}

export function recordScheduledSessionFailure(
  deps: ScheduleDeps & { user?: UserRecord },
  sessionId: string,
  reason: string,
  at = nowMs(),
): boolean {
  const row = deps.db.select().from(schedule).where(eq(schedule.lastRunStepId, sessionId)).get();
  if (!row || FINISHED_RUN_STATUSES.has(row.lastRunStatus ?? '')) return false;
  recordScheduleFailure(deps, row.id, reason, at, sessionId);
  return true;
}

export function settleScheduledSessionCompletion(db: Db, sessionId: string): void {
  const row = db.select().from(schedule).where(eq(schedule.lastRunStepId, sessionId)).get();
  if (!row || FINISHED_RUN_STATUSES.has(row.lastRunStatus ?? '')) return;
  db.update(schedule)
    .set({
      consecutiveFailures: 0,
      retryCount: 0,
      retryNotBefore: null,
      lastRunStatus: 'completed',
      lastRunError: null,
    })
    .where(and(eq(schedule.id, row.id), eq(schedule.lastRunStepId, sessionId)))
    .run();
}

function textFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        typeof part === 'object' &&
        part !== null &&
        'text' in part &&
        typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : '',
      )
      .join('')
      .trim();
  }
  if (
    typeof content === 'object' &&
    content !== null &&
    'text' in content &&
    typeof (content as { text?: unknown }).text === 'string'
  ) {
    return (content as { text: string }).text.trim();
  }
  return '';
}

function extractScheduleSummary(
  db: Db,
  stepRow: Pick<ScheduledStepRef, 'kind' | 'buildId'>,
): string | null {
  if (stepRow.kind === 'chief') {
    const rows = db
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, stepRow.buildId),
          eq(chiefMessage.role, 'assistant'),
          sql`(case when json_valid(${chiefMessage.content}) then json_extract(${chiefMessage.content}, '$.kind') end) is not 'modelCall'`,
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), desc(chiefMessage.id))
      .limit(10)
      .all();
    for (const row of rows) {
      const text = textFromContent(row.content);
      if (text !== '' && !text.startsWith('{')) return text.slice(0, 240);
    }
    return null;
  }
  const msgRows = db
    .select({ content: message.content })
    .from(message)
    .where(
      and(
        eq(message.conversationId, stepRow.buildId),
        eq(message.role, 'assistant'),
        sql`(case when json_valid(${message.content}) then json_extract(${message.content}, '$.kind') end) is not 'modelCall'`,
      ),
    )
    .orderBy(desc(message.createdAt), desc(message.id))
    .limit(10)
    .all();
  for (const row of msgRows) {
    const text = textFromContent(row.content);
    if (text !== '') return text.slice(0, 240);
  }
  return null;
}

export function formatScheduleFailureNotice(
  reason: string,
  paused = !scheduleFailureIsTransient(reason),
): ServerNotice {
  return serverNotice(paused ? 'schedule_failed_paused' : 'schedule_failed_retry', { reason });
}

export function notifyScheduleTarget(
  deps: ScheduleDeps & { user: UserRecord },
  row: Pick<ScheduleRow, 'todoId' | 'chiefThreadId'>,
  notice: ServerNotice | null,
  snippet: string | null = null,
): void {
  if (row.todoId !== null) {
    const todoRow = deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get();
    if (todoRow) notifyScheduleRun(deps, todoRow, notice, snippet);
    return;
  }
  if (row.chiefThreadId !== null) {
    const threadRow = deps.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, row.chiefThreadId))
      .get();
    if (threadRow) {
      notifyScheduleRun(
        deps,
        {
          id: threadRow.id,
          teamId: threadRow.teamId,
          title: threadRow.title,
          projectId: null,
          seqNum: null,
        },
        notice,
        snippet,
      );
    }
  }
}

export function finishScheduledStep(
  deps: ScheduleDeps & { user: UserRecord },
  stepRow: ScheduledStepRef,
  outcome: { status: 'completed' | 'stopped' } | { status: 'failed'; error: string } = {
    status: 'completed',
  },
  options: { assistantText?: string } = {},
): void {
  const row = deps.db.select().from(schedule).where(eq(schedule.lastRunStepId, stepRow.id)).get();
  if (stepRow.kind !== 'chief') dispatchEventScheduleClaims(deps, stepRow, row?.id);
  if (!row || FINISHED_RUN_STATUSES.has(row.lastRunStatus ?? '')) return;
  if (outcome.status === 'failed') {
    settleAutomationRun(deps.db, {
      sessionId: stepRow.id,
      text: '',
      isDirectUserTurn: false,
      error: outcome.error,
    });
    recordScheduleFailure(deps, row.id, outcome.error, nowMs(), stepRow.id);
    return;
  }
  if (outcome.status === 'stopped') {
    settleScheduledStepOutcome(deps.db, stepRow, 'stopped');
    return;
  }
  const assistantText = options.assistantText?.trim();
  const snippet =
    options.assistantText === undefined
      ? extractScheduleSummary(deps.db, stepRow)
      : assistantText
        ? assistantText.slice(0, 240)
        : null;
  const settlement = settleAutomationRun(deps.db, {
    sessionId: stepRow.id,
    text: snippet ?? '',
    isDirectUserTurn: false,
  });
  if (!settlement.suppress) notifyScheduleTarget(deps, row, null, snippet);
  if (settlement.run === null) settleScheduledStepOutcome(deps.db, stepRow, 'completed');
}
