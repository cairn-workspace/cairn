import type {
  CreateScheduleBody,
  PatchScheduleBody,
  ScheduleKind,
  ScheduleRecord,
  StepKind,
  UpdateScheduleBody,
  UserRecord,
} from '@cairn/shared';
import {
  AUTOMATION_PAUSE_AFTER_CONSECUTIVE_FAILURES,
  AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS,
  classifyStepFailure,
  isChiefSideThreadId,
  isProviderOutage,
  type ServerNotice,
  serverNotice,
} from '@cairn/shared';
import { Cron } from 'croner';
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  like,
  lte,
  ne,
  not,
  notInArray,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { type CommitEffects, runAfterCommit } from '../../db/commit-effects.js';
import { databaseIdentity } from '../../db/identity.js';
import {
  automationRun,
  build,
  chief,
  chiefMessage,
  chiefThread,
  dueEvent,
  message,
  project,
  schedule,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { newWebhookToken, webhookSecretOf } from '../../lib/webhook-token.js';
import { notifyScheduleRun } from '../notifications/notifications.js';
import type { VapidKeys } from '../notifications/push.js';
import { projectOfTodo } from '../projects/git.js';
import { outsideArchivedProject } from '../projects/project-visibility.js';
import { assertProjectWritable } from '../projects/project-writable.js';
import type { TeamStreamHub } from '../system/events.js';
import {
  automationTriggerKey,
  clearManualTriggerKeySql,
  evaluateAutomationIngress,
  MANUAL_TRIGGER_KEY_PREFIX,
  settleAutomationRun,
} from './automation-pipeline.js';

export { clearManualTriggerKeySql, MANUAL_TRIGGER_KEY_PREFIX };

export interface ScheduleDeps extends CommitEffects {
  db: Db;
  hub: TeamStreamHub;
  vapidKeys?: VapidKeys | null;
}

type ScheduleRow = typeof schedule.$inferSelect;

type ScheduledStepRef = {
  id: string;
  buildId: string;
  kind: StepKind;
};

export const WORKER_SCHEDULE_MIN_INTERVAL_MS = 60_000;

export function isWorkerSchedule(createdBy: string): boolean {
  return createdBy.startsWith('worker:');
}

export function serverTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/**
 * The owner's zone as last reported by a client (the chief row stores it on
 * every composer message). Falls back to the server zone until a client has
 * reported one.
 */
export function ownerTimeZone(db: Db, teamId: string): string {
  const row = db.select({ tz: chief.tz }).from(chief).where(eq(chief.teamId, teamId)).get();
  return row?.tz != null && isValidTimezone(row.tz) ? row.tz : serverTimezone();
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }).format();
    return true;
  } catch {
    return false;
  }
}

export function assertValidTimezone(tz: string): void {
  if (!isValidTimezone(tz)) throw new HttpError(400, 'invalid schedule timezone');
}

export function wallClockParts(
  atMs: number,
  tz: string,
): { minute: number; hour: number; dow: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    minute: 'numeric',
    hour: 'numeric',
    hour12: false,
    weekday: 'short',
  }).formatToParts(new Date(atMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '0';
  const DOW: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const hour = Number.parseInt(get('hour'), 10) % 24;
  return { minute: Number.parseInt(get('minute'), 10), hour, dow: DOW[get('weekday')] ?? 0 };
}

export function isTriggerKind(kind: ScheduleKind): kind is 'event' | 'webhook' {
  return kind === 'event' || kind === 'webhook';
}

export function isRecurring(
  kind: ScheduleKind,
): kind is Exclude<ScheduleKind, 'once' | 'event' | 'webhook'> {
  return kind !== 'once' && !isTriggerKind(kind);
}

export function cronExpressionFor(
  kind: ScheduleKind,
  atMs: number | null,
  tz: string,
  cron: string | null = null,
): string | null {
  if (!isRecurring(kind)) return null;
  if (kind === 'cron') return cron;
  if (atMs === null) throw new HttpError(400, 'missing schedule anchor');
  const { minute, hour, dow } = wallClockParts(atMs, tz);
  switch (kind) {
    case 'hourly':
      return `${minute} * * * *`;
    case 'daily':
      return `${minute} ${hour} * * *`;
    case 'weekly':
      return `${minute} ${hour} * * ${dow}`;
  }
}

function parseCronJob(expr: string, tz: string): Cron {
  if (!isValidTimezone(tz)) {
    throw new HttpError(400, 'invalid schedule cron expression or timezone');
  }
  try {
    return new Cron(expr, { timezone: tz, paused: true });
  } catch {
    throw new HttpError(400, 'invalid schedule cron expression or timezone');
  }
}

export function computeNextRunAt(
  kind: ScheduleKind,
  atMs: number | null,
  tz: string,
  fromMs: number,
  cron: string | null = null,
): number {
  if (!isRecurring(kind)) {
    if (atMs === null) throw new HttpError(400, 'missing schedule anchor');
    return atMs;
  }
  const expr = cronExpressionFor(kind, atMs, tz, cron);
  if (expr === null) throw new HttpError(400, 'missing schedule cron expression');
  const next = parseCronJob(expr, tz).nextRun(new Date(fromMs));
  if (next === null) {
    throw new HttpError(400, 'invalid schedule cron expression or timezone');
  }
  return next.getTime();
}

const SQLITE_IN_CHUNK_SIZE = 500;

function chunkIds(ids: readonly string[]): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < ids.length; i += SQLITE_IN_CHUNK_SIZE) {
    chunks.push(ids.slice(i, i + SQLITE_IN_CHUNK_SIZE));
  }
  return chunks;
}

type TodoRow = typeof todo.$inferSelect;
type ChiefThreadRow = typeof chiefThread.$inferSelect;
type ProjectRow = typeof project.$inferSelect;

function buildTodoScheduleRecord(
  row: ScheduleRow,
  todoRow: TodoRow,
  projectRow: ProjectRow | undefined,
): ScheduleRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    todoId: row.todoId,
    chiefThreadId: null,
    kind: row.kind,
    cron: row.cron,
    prompt: row.prompt,
    enabled: row.enabled,
    at: row.at,
    tz: row.tz,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    lastRunStatus: row.lastRunStatus,
    lastRunError: row.lastRunError,
    pausedReason: row.pausedReason,
    precheckCommand: row.precheckCommand,
    precheckTimeoutMs: row.precheckTimeoutMs,
    skipIfRunning: row.skipIfRunning,
    consecutiveFailures: row.consecutiveFailures,
    retryCount: row.retryCount,
    lastTriggerKey: row.lastTriggerKey,
    lastPrecheckAt: row.lastPrecheckAt,
    lastPrecheckExitCode: row.lastPrecheckExitCode,
    lastPrecheckError: row.lastPrecheckError,
    triggerSpec: row.triggerSpec,
    webhookMasked: row.webhookMasked,
    webhookLastUsedAt: row.webhookLastUsedAt,
    missedRunWindowMs: row.missedRunWindowMs,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
    todo: {
      seqNum: todoRow.seqNum,
      title: todoRow.title,
      phase: todoRow.phase,
      projectName: projectRow?.name ?? '',
      ownerId: todoRow.ownerId ?? todoRow.createdBy ?? '',
    },
    thread: null,
  };
}

function buildThreadScheduleRecord(
  row: ScheduleRow,
  threadRow: ChiefThreadRow,
  projectRow: ProjectRow | undefined,
): ScheduleRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    todoId: null,
    chiefThreadId: row.chiefThreadId,
    kind: row.kind,
    cron: row.cron,
    prompt: row.prompt,
    enabled: row.enabled,
    at: row.at,
    tz: row.tz,
    nextRunAt: row.nextRunAt,
    lastRunAt: row.lastRunAt,
    lastRunStatus: row.lastRunStatus,
    lastRunError: row.lastRunError,
    pausedReason: row.pausedReason,
    precheckCommand: row.precheckCommand,
    precheckTimeoutMs: row.precheckTimeoutMs,
    skipIfRunning: row.skipIfRunning,
    consecutiveFailures: row.consecutiveFailures,
    retryCount: row.retryCount,
    lastTriggerKey: row.lastTriggerKey,
    lastPrecheckAt: row.lastPrecheckAt,
    lastPrecheckExitCode: row.lastPrecheckExitCode,
    lastPrecheckError: row.lastPrecheckError,
    triggerSpec: row.triggerSpec,
    webhookMasked: row.webhookMasked,
    webhookLastUsedAt: row.webhookLastUsedAt,
    missedRunWindowMs: row.missedRunWindowMs,
    createdAt: row.createdAt,
    createdBy: row.createdBy,
    todo: null,
    thread: {
      id: threadRow.id,
      title: threadRow.title || row.prompt.trim().slice(0, 60) || 'Coordinator',
      projectName: projectRow?.name ?? '',
    },
  };
}

export function toScheduleRecord(deps: ScheduleDeps, row: ScheduleRow): ScheduleRecord | null {
  if (row.todoId !== null) {
    const todoRow = deps.db
      .select()
      .from(todo)
      .where(and(eq(todo.id, row.todoId), eq(todo.teamId, row.teamId)))
      .get();
    if (!todoRow) return null;
    const projectRow = projectOfTodo(deps.db, todoRow);
    return buildTodoScheduleRecord(row, todoRow, projectRow);
  }
  if (row.chiefThreadId === null) return null;
  const threadRow = deps.db
    .select()
    .from(chiefThread)
    .where(and(eq(chiefThread.id, row.chiefThreadId), eq(chiefThread.teamId, row.teamId)))
    .get();
  if (!threadRow) return null;
  const projectRow =
    threadRow.projectId !== null
      ? deps.db
          .select()
          .from(project)
          .where(and(eq(project.id, threadRow.projectId), eq(project.teamId, row.teamId)))
          .get()
      : undefined;
  return buildThreadScheduleRecord(row, threadRow, projectRow);
}

export function listSchedules(deps: ScheduleDeps, teamId: string): ScheduleRecord[] {
  const rows = deps.db
    .select()
    .from(schedule)
    .where(and(eq(schedule.teamId, teamId), outsideArchivedProject(deps.db, schedule.projectId)))
    .all();
  if (rows.length === 0) return [];

  const todoIds = new Set<string>();
  const threadIds = new Set<string>();
  for (const row of rows) {
    if (row.todoId !== null) {
      todoIds.add(row.todoId);
    } else if (row.chiefThreadId !== null) {
      threadIds.add(row.chiefThreadId);
    }
  }

  const todosById = new Map<string, TodoRow>();
  for (const chunk of chunkIds(Array.from(todoIds))) {
    const matched = deps.db
      .select()
      .from(todo)
      .where(and(eq(todo.teamId, teamId), inArray(todo.id, chunk)))
      .all();
    for (const item of matched) todosById.set(item.id, item);
  }

  const threadsById = new Map<string, ChiefThreadRow>();
  for (const chunk of chunkIds(Array.from(threadIds))) {
    const matched = deps.db
      .select()
      .from(chiefThread)
      .where(and(eq(chiefThread.teamId, teamId), inArray(chiefThread.id, chunk)))
      .all();
    for (const item of matched) threadsById.set(item.id, item);
  }

  const projectIds = new Set<string>();
  for (const item of todosById.values()) {
    if (item.projectId !== null) projectIds.add(item.projectId);
  }
  for (const item of threadsById.values()) {
    if (item.projectId !== null) projectIds.add(item.projectId);
  }

  const projectsById = new Map<string, ProjectRow>();
  for (const chunk of chunkIds(Array.from(projectIds))) {
    const matched = deps.db
      .select()
      .from(project)
      .where(and(eq(project.teamId, teamId), inArray(project.id, chunk)))
      .all();
    for (const item of matched) projectsById.set(item.id, item);
  }

  const records: ScheduleRecord[] = [];
  for (const row of rows) {
    if (row.todoId !== null) {
      const todoRow = todosById.get(row.todoId);
      if (!todoRow) continue;
      const projectRow =
        todoRow.projectId !== null ? projectsById.get(todoRow.projectId) : undefined;
      records.push(buildTodoScheduleRecord(row, todoRow, projectRow));
      continue;
    }
    if (row.chiefThreadId === null) continue;
    const threadRow = threadsById.get(row.chiefThreadId);
    if (!threadRow) continue;
    const projectRow =
      threadRow.projectId !== null ? projectsById.get(threadRow.projectId) : undefined;
    records.push(buildThreadScheduleRecord(row, threadRow, projectRow));
  }
  return records;
}

function scheduleProjectId(
  db: Db,
  row: Pick<ScheduleRow, 'projectId' | 'todoId' | 'chiefThreadId'>,
): string | null {
  if (row.projectId !== null) return row.projectId;
  if (row.todoId !== null) {
    return (
      db.select({ projectId: todo.projectId }).from(todo).where(eq(todo.id, row.todoId)).get()
        ?.projectId ?? null
    );
  }
  if (row.chiefThreadId !== null) {
    return (
      db
        .select({ projectId: chiefThread.projectId })
        .from(chiefThread)
        .where(eq(chiefThread.id, row.chiefThreadId))
        .get()?.projectId ?? null
    );
  }
  return null;
}

export function assertScheduleProjectWritable(
  db: Db,
  teamId: string,
  row: Pick<ScheduleRow, 'projectId' | 'todoId' | 'chiefThreadId'>,
): void {
  const projectId = scheduleProjectId(db, row);
  if (projectId !== null) assertProjectWritable(db, teamId, projectId);
}

export function assertScheduleTargetActive(
  db: Db,
  teamId: string,
  target: { todoId: string | null; chiefThreadId: string | null; projectId: string | null },
): void {
  if (target.todoId !== null) {
    const todoRow = db.select().from(todo).where(eq(todo.id, target.todoId)).get();
    if (todoRow && todoRow.archivedAt !== null) {
      throw new HttpError(409, 'This schedule belongs to an archived thread');
    }
  }
  if (target.chiefThreadId !== null) {
    const threadRow = db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, target.chiefThreadId))
      .get();
    if (threadRow && threadRow.archivedAt !== null) {
      throw new HttpError(409, 'This schedule belongs to an archived thread');
    }
  }
  assertScheduleProjectWritable(db, teamId, target);
}

export function createSchedule(
  deps: ScheduleDeps,
  input: CreateScheduleBody & { teamId: string; createdBy: string },
  options: { webhookToken?: string } = {},
): ScheduleRecord {
  const hasTodo = input.todoId !== undefined;
  const hasThread = input.chiefThreadId !== undefined;
  if (hasTodo === hasThread) {
    throw new HttpError(400, 'schedule requires exactly one of todoId or chiefThreadId');
  }
  let projectId: string | null = null;
  let todoId: string | null = null;
  let chiefThreadId: string | null = null;
  if (input.todoId !== undefined) {
    const todoRow = deps.db.select().from(todo).where(eq(todo.id, input.todoId)).get();
    if (!todoRow || todoRow.teamId !== input.teamId) {
      throw new HttpError(404, `todo ${input.todoId} not found`);
    }
    projectId = input.projectId ?? todoRow.projectId;
    if (projectId !== todoRow.projectId) {
      throw new HttpError(400, 'invalid projectId: todo belongs to another project');
    }
    todoId = todoRow.id;
  } else if (input.chiefThreadId !== undefined) {
    const threadRow = deps.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, input.chiefThreadId))
      .get();
    if (!threadRow || threadRow.teamId !== input.teamId || isChiefSideThreadId(threadRow.id)) {
      throw new HttpError(404, `chief thread ${input.chiefThreadId} not found`);
    }
    if (input.kind === 'event') {
      throw new HttpError(400, 'Coordinator-thread schedule cannot use event trigger');
    }
    if ((input.prompt?.trim() ?? '') === '') {
      throw new HttpError(400, 'Coordinator-thread schedule requires non-empty prompt');
    }
    projectId = input.projectId !== undefined ? input.projectId : threadRow.projectId;
    if (projectId !== threadRow.projectId) {
      throw new HttpError(400, 'invalid projectId: thread belongs to another project');
    }
    if (projectId !== null) {
      const projectRow = deps.db.select().from(project).where(eq(project.id, projectId)).get();
      if (!projectRow || projectRow.teamId !== input.teamId) {
        throw new HttpError(404, `project ${projectId} not found`);
      }
    }
    chiefThreadId = threadRow.id;
  }
  assertScheduleTargetActive(deps.db, input.teamId, { todoId, chiefThreadId, projectId });
  const tz = input.tz ?? ownerTimeZone(deps.db, input.teamId);
  assertValidTimezone(tz);
  const now = nowMs();
  const id = newRecordId();
  const at = input.at ?? null;
  const cron = cronExpressionFor(input.kind, at, tz, input.cron ?? null);
  const webhook =
    input.kind === 'webhook'
      ? webhookSecretOf(options.webhookToken ?? newWebhookToken().token)
      : null;
  const triggerSpec = isTriggerKind(input.kind) ? (input.triggerSpec ?? null) : null;
  const waitTimeoutMs = triggerSpec?.wait?.timeoutMs;
  const enabled = input.enabled ?? true;
  const computedNextRunAt = isTriggerKind(input.kind)
    ? waitTimeoutMs !== undefined
      ? now + waitTimeoutMs
      : null
    : computeNextRunAt(input.kind, at, tz, now, cron);
  const nextRunAt = enabled ? computedNextRunAt : null;
  const values = {
    id,
    teamId: input.teamId,
    projectId,
    todoId,
    chiefThreadId,
    kind: input.kind,
    at,
    cron,
    prompt: input.prompt ?? '',
    enabled,
    tz,
    triggerSpec,
    webhookTokenHash: webhook?.hash ?? null,
    webhookMasked: webhook?.masked ?? null,
    webhookDeliveries: input.kind === 'webhook' ? [] : null,
    webhookLastUsedAt: null,
    missedRunWindowMs: input.missedRunWindowMs ?? null,
    createdAt: now,
    nextRunAt,
    lastRunAt: null,
    lastRunStatus: null,
    lastRunError: null,
    lastRunStepId: null,
    retryNotBefore: null,
    pausedReason: null,
    precheckCommand: input.precheckCommand ?? null,
    precheckTimeoutMs: input.precheckTimeoutMs ?? AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS,
    skipIfRunning: input.skipIfRunning ?? false,
    consecutiveFailures: 0,
    retryCount: 0,
    lastTriggerKey: null,
    lastPrecheckAt: null,
    lastPrecheckExitCode: null,
    lastPrecheckError: null,
    createdBy: input.createdBy,
  };
  if (todoId !== null) {
    const { id: _id, createdAt: _createdAt, ...updateValues } = values;
    deps.db.transaction(() => {
      deps.db
        .insert(schedule)
        .values(values)
        .onConflictDoUpdate({ target: schedule.todoId, set: updateValues })
        .run();
      const persisted = deps.db
        .select({ id: schedule.id })
        .from(schedule)
        .where(eq(schedule.todoId, todoId))
        .get();
      if (persisted !== undefined && persisted.id !== id) {
        clearScheduleDueEvent(deps.db, persisted.id);
      }
    });
  } else {
    deps.db.insert(schedule).values(values).run();
  }
  const row =
    todoId !== null
      ? deps.db.select().from(schedule).where(eq(schedule.todoId, todoId)).get()
      : deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  const record = row ? toScheduleRecord(deps, row) : null;
  if (!record) throw new Error('schedule missing after insert');
  notifyScheduleClock(deps.db, deps);
  return record;
}

export interface UpdateScheduleResult {
  record: ScheduleRecord;
  webhookToken: string | null;
}

export function updateSchedule(
  deps: ScheduleDeps,
  id: string,
  input: UpdateScheduleBody & { teamId: string },
  options: { webhookToken?: string } = {},
): UpdateScheduleResult | null {
  const existing = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  if (!existing || existing.teamId !== input.teamId) return null;
  if (input.todoId !== undefined && input.todoId !== existing.todoId) {
    throw new HttpError(400, 'invalid todoId: schedule belongs to another todo');
  }
  if (input.chiefThreadId !== undefined && input.chiefThreadId !== existing.chiefThreadId) {
    throw new HttpError(400, 'invalid chiefThreadId: schedule belongs to another thread');
  }
  if (input.projectId !== undefined && input.projectId !== existing.projectId) {
    throw new HttpError(400, 'invalid projectId: target belongs to another project');
  }
  assertScheduleTargetActive(deps.db, input.teamId, existing);
  const nextPrompt = input.prompt ?? existing.prompt;
  if (existing.chiefThreadId !== null && input.kind === 'event') {
    throw new HttpError(400, 'Coordinator-thread schedule cannot use event trigger');
  }
  if (existing.chiefThreadId !== null && nextPrompt.trim() === '') {
    throw new HttpError(400, 'Coordinator-thread schedule requires non-empty prompt');
  }
  const tz = input.tz ?? existing.tz;
  assertValidTimezone(tz);
  const now = nowMs();
  const at = input.at ?? null;
  const cron = cronExpressionFor(input.kind, at, tz, input.cron ?? null);
  const enabled = input.enabled ?? existing.enabled;
  const isWebhook = input.kind === 'webhook';
  const rotate = isWebhook && input.rotateWebhook === true;
  const needsFreshWebhook =
    isWebhook && (existing.kind !== 'webhook' || existing.webhookTokenHash === null || rotate);
  const issuedToken = needsFreshWebhook ? (options.webhookToken ?? newWebhookToken().token) : null;
  const webhook = issuedToken !== null ? webhookSecretOf(issuedToken) : null;
  const triggerSpec = !isTriggerKind(input.kind)
    ? null
    : input.triggerSpec !== undefined
      ? input.triggerSpec
      : existing.kind === input.kind
        ? existing.triggerSpec
        : null;
  const triggerSpecChanged = JSON.stringify(triggerSpec) !== JSON.stringify(existing.triggerSpec);
  const timingChanged =
    input.kind !== existing.kind ||
    at !== existing.at ||
    cron !== existing.cron ||
    tz !== existing.tz ||
    enabled !== existing.enabled ||
    triggerSpecChanged ||
    (isWebhook && input.rotateWebhook === true);
  const waitTimeoutMs = triggerSpec?.wait?.timeoutMs;
  const rearmTriggerWait =
    isTriggerKind(input.kind) &&
    enabled &&
    (!existing.enabled || existing.kind !== input.kind || rotate || triggerSpecChanged);
  const validatedNextRunAt = isTriggerKind(input.kind)
    ? null
    : computeNextRunAt(input.kind, at, tz, now, cron);
  const nextRunAt = !enabled
    ? null
    : !timingChanged
      ? existing.nextRunAt
      : isTriggerKind(input.kind)
        ? rearmTriggerWait
          ? waitTimeoutMs !== undefined
            ? now + waitTimeoutMs
            : null
          : existing.nextRunAt
        : validatedNextRunAt;
  const webhookPatch = !isWebhook
    ? {
        webhookTokenHash: null,
        webhookMasked: null,
        webhookDeliveries: null,
        webhookLastUsedAt: null,
      }
    : webhook !== null
      ? {
          webhookTokenHash: webhook.hash,
          webhookMasked: webhook.masked,
          webhookDeliveries: [],
          webhookLastUsedAt: null,
        }
      : {};
  deps.db.transaction(() => {
    deps.db
      .update(schedule)
      .set({
        kind: input.kind,
        at,
        cron,
        prompt: input.prompt ?? existing.prompt,
        enabled,
        tz,
        triggerSpec,
        missedRunWindowMs:
          input.missedRunWindowMs !== undefined
            ? input.missedRunWindowMs
            : existing.missedRunWindowMs,
        nextRunAt,
        pausedReason: enabled ? null : existing.pausedReason,
        precheckCommand:
          input.precheckCommand !== undefined ? input.precheckCommand : existing.precheckCommand,
        precheckTimeoutMs: input.precheckTimeoutMs ?? existing.precheckTimeoutMs,
        skipIfRunning:
          input.skipIfRunning !== undefined ? input.skipIfRunning : existing.skipIfRunning,
        retryNotBefore: !enabled || timingChanged ? null : existing.retryNotBefore,
        ...(enabled && !existing.enabled ? { consecutiveFailures: 0, retryCount: 0 } : {}),
        ...(rearmTriggerWait
          ? { lastTriggerKey: null }
          : !enabled || timingChanged
            ? { lastTriggerKey: clearManualTriggerKeySql() }
            : {}),
        ...webhookPatch,
      })
      .where(eq(schedule.id, id))
      .run();
    if (timingChanged) clearScheduleDueEvent(deps.db, id);
  });
  const row = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  const record = row ? toScheduleRecord(deps, row) : null;
  if (!record) return null;
  notifyScheduleClock(deps.db, deps);
  return { record, webhookToken: issuedToken };
}

export function deleteSchedule(
  deps: ScheduleDeps & { user: UserRecord },
  id: string,
  teamId: string,
): boolean {
  const row = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  if (!row || row.teamId !== teamId) return false;
  assertScheduleProjectWritable(deps.db, teamId, row);
  deps.db.delete(schedule).where(eq(schedule.id, id)).run();
  notifyScheduleClock(deps.db, deps);
  return true;
}

export function reenableSchedule(
  deps: ScheduleDeps,
  id: string,
  now = nowMs(),
): ScheduleRow | null {
  const row = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  if (row === undefined) return null;
  const nextRunAt = isRecurring(row.kind)
    ? computeNextRunAt(row.kind, row.at, row.tz, now, row.cron)
    : isTriggerKind(row.kind)
      ? row.triggerSpec?.wait?.timeoutMs !== undefined
        ? now + row.triggerSpec.wait.timeoutMs
        : null
      : row.at !== null && row.at > now
        ? row.at
        : null;
  deps.db.transaction(() => {
    deps.db
      .update(schedule)
      .set({
        enabled: true,
        pausedReason: null,
        retryNotBefore: null,
        nextRunAt,
        consecutiveFailures: 0,
        retryCount: 0,
        lastTriggerKey: isTriggerKind(row.kind) ? null : clearManualTriggerKeySql(),
      })
      .where(eq(schedule.id, id))
      .run();
    clearScheduleDueEvent(deps.db, id);
  });
  notifyScheduleClock(deps.db, deps);
  return deps.db.select().from(schedule).where(eq(schedule.id, id)).get() ?? null;
}

export function setScheduleEnabled(
  deps: ScheduleDeps,
  id: string,
  body: PatchScheduleBody,
  teamId: string,
): ScheduleRecord | null {
  const row = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  if (!row || row.teamId !== teamId) return null;
  if (body.enabled) {
    assertScheduleTargetActive(deps.db, teamId, row);
  } else {
    assertScheduleProjectWritable(deps.db, teamId, row);
  }
  if (row.enabled !== body.enabled) {
    if (body.enabled) {
      const updated = reenableSchedule(deps, id);
      return updated ? toScheduleRecord(deps, updated) : null;
    }
    deps.db
      .update(schedule)
      .set({
        enabled: false,
        nextRunAt: null,
        retryNotBefore: null,
        lastTriggerKey: clearManualTriggerKeySql(),
      })
      .where(eq(schedule.id, id))
      .run();
  }
  const updated = deps.db.select().from(schedule).where(eq(schedule.id, id)).get();
  notifyScheduleClock(deps.db, deps);
  return updated ? toScheduleRecord(deps, updated) : null;
}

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

/**
 * `runScheduleNow` marks one pending manual fire with a `manual:` trigger key.
 * Rows that predate the key being consumed on fire still carry it and would
 * classify every later periodic fire as a duplicate manual trigger. A consumed
 * key has an `automation_run` row for it, so clear those once at startup while
 * leaving a genuinely pending manual fire and its `nextRunAt` untouched.
 */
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

export function parseThreadCadence(
  cadence: string,
  fromMs = nowMs(),
): { kind: 'once'; at: number } | { kind: 'cron'; cron: string; at: null } {
  const relative = /^in ([1-9]\d*) (seconds?|minutes?|hours?|days?)$/.exec(cadence);
  if (relative) {
    const units: Record<string, number> = {
      second: 1000,
      minute: 60_000,
      hour: 3_600_000,
      day: 86_400_000,
    };
    const unit = relative[2]?.replace(/s$/, '') ?? '';
    const at = fromMs + Number(relative[1]) * (units[unit] ?? 0);
    if (!Number.isSafeInteger(at) || at > 8_640_000_000_000_000) {
      throw new HttpError(400, 'invalid schedule delay');
    }
    assertWorkerScheduleInterval({ kind: 'once', at, tz: serverTimezone(), cron: null }, fromMs);
    return { kind: 'once', at };
  }
  if (cadence.startsWith('at ')) {
    const timestamp = cadence.slice(3);
    const at = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      timestamp,
    )
      ? Date.parse(timestamp)
      : Number.NaN;
    const wallClock = Date.parse(`${timestamp.slice(0, 19)}Z`);
    if (
      !Number.isSafeInteger(at) ||
      at <= fromMs ||
      !Number.isSafeInteger(wallClock) ||
      new Date(wallClock).toISOString().slice(0, 19) !== timestamp.slice(0, 19)
    ) {
      throw new HttpError(400, 'invalid schedule timestamp: expected a future ISO timestamp');
    }
    assertWorkerScheduleInterval({ kind: 'once', at, tz: serverTimezone(), cron: null }, fromMs);
    return { kind: 'once', at };
  }
  if (cadence.split(/\s+/).length !== 5) {
    throw new HttpError(
      400,
      'invalid schedule cadence: expected a delay, ISO timestamp or five-field cron',
    );
  }
  assertWorkerScheduleInterval(
    { kind: 'cron', at: null, tz: serverTimezone(), cron: cadence },
    fromMs,
  );
  return { kind: 'cron', cron: cadence, at: null };
}

export function assertWorkerScheduleInterval(
  cadence: Pick<ScheduleRow, 'kind' | 'at' | 'tz' | 'cron'>,
  fromMs: number,
  checkOnce = true,
): void {
  const first = computeNextRunAt(cadence.kind, cadence.at, cadence.tz, fromMs, cadence.cron);
  if (cadence.kind === 'once') {
    if (checkOnce && first - fromMs < WORKER_SCHEDULE_MIN_INTERVAL_MS) {
      throw new HttpError(400, 'worker schedules require an interval of at least 1 minute');
    }
    return;
  }
  const expression = cronExpressionFor(cadence.kind, cadence.at, cadence.tz, cadence.cron);
  if (expression === null) throw new HttpError(400, 'missing schedule cron expression');
  const dayMs = 24 * 60 * 60_000;
  const job = parseCronJob(expression, cadence.tz);
  const firstFire = job.nextRun(new Date(first - dayMs));
  if (firstFire === null) {
    throw new HttpError(400, 'invalid schedule cron expression or timezone');
  }
  let previous = firstFire.getTime();
  while (previous <= first + dayMs) {
    const nextFire = job.nextRun(new Date(previous));
    if (nextFire === null) break;
    const next = nextFire.getTime();
    if (next - previous < WORKER_SCHEDULE_MIN_INTERVAL_MS) {
      throw new HttpError(400, 'worker schedules require an interval of at least 1 minute');
    }
    previous = next;
  }
}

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

/**
 * The single circuit breaker for one failed schedule run. Every path that
 * records a failure calls this exactly once: it increments the streak, backs
 * the next fire off by {@link SCHEDULE_FAILURE_RETRY_BACKOFF_MS}, and at
 * {@link DISPATCH_CIRCUIT_BREAK_FAILURES} consecutive failures pauses the
 * schedule and notifies the owner.
 */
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
    // A skipIfRunning record written after the failing run started is newer than
    // that run, so a plain "latest run" lookup lands on the skip, not the failure.
    // Bind the cap to the run that failed.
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

function dispatchEventScheduleClaims(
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
  // Legacy schedule tracking is retired, so there are no remaining active
  // steps or prior routine runs to filter against.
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
  // Legacy outcome tracking is retired; resolve the schedule by the live
  // `schedule.lastRunStepId` marker instead.
  const row = db.select().from(schedule).where(eq(schedule.lastRunStepId, stepRow.id)).get();
  if (!row || FINISHED_RUN_STATUSES.has(row.lastRunStatus ?? '')) return;
  db.update(schedule)
    .set({ lastRunStatus: status, lastRunError: null, retryNotBefore: null })
    .where(and(eq(schedule.id, row.id), eq(schedule.lastRunStepId, stepRow.id)))
    .run();
}

/**
 * Record a failed OAR worker session against the schedule that dispatched it.
 * Resolves the schedule by the live `lastRunStepId` marker so sessions without
 * an `automation_run` row take the same circuit breaker as every other failure.
 * Returns true when this session's failure was recorded and the owner was
 * notified, so the caller can skip a second, blank lifecycle notification.
 */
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

/**
 * Settle a successful OAR worker session whose schedule has no `automation_run`
 * row to reset the streak and mark the run completed.
 */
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
  // Legacy schedule tracking is retired; resolve the schedule by the live
  // `schedule.lastRunStepId` marker instead.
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
