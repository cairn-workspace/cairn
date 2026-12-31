import type {
  CreateScheduleBody,
  PatchScheduleBody,
  ScheduleRecord,
  UpdateScheduleBody,
  UserRecord,
} from '@cairn/shared';
import {
  ACTIVE_WORKER_SLOT_STATUSES,
  AUTOMATION_PRECHECK_DEFAULT_TIMEOUT_MS,
  chiefAutomationThreadId,
  isChiefSideThreadId,
} from '@cairn/shared';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  chiefThread,
  coordinatorInput,
  machine,
  project,
  schedule,
  session,
  todo,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { newWebhookToken, webhookSecretOf } from '../../lib/webhook-token.js';
import { liveCoordinatorInputs } from '../../runtime/coordinator/coordinator-inputs.js';
import { projectOfTodo } from '../../state/projects/git.js';
import { outsideArchivedProject } from '../../state/projects/project-visibility.js';
import { assertProjectWritable } from '../../state/projects/project-writable.js';
import { mergingBuildsOf } from '../builds/merging-builds.js';
import { clearManualTriggerKeySql } from './automation-pipeline.js';

import {
  assertMinimumScheduleInterval,
  assertValidTimezone,
  computeNextRunAt,
  cronExpressionFor,
  isRecurring,
  isTriggerKind,
  isWorkerSchedule,
  ownerTimeZone,
  type ScheduleDeps,
  type ScheduleRow,
} from './schedule-cadence.js';
import { clearScheduleDueEvent, notifyScheduleClock } from './schedule-dispatch.js';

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

export function isScheduleTargetRunning(
  db: Db,
  row: Pick<ScheduleRow, 'id' | 'chiefThreadId' | 'todoId'>,
): boolean {
  if (row.chiefThreadId !== null) {
    const runThreadId = chiefAutomationThreadId(row.id);
    if (mergingBuildsOf(db).has(runThreadId)) return true;
    const thread = db
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, runThreadId))
      .get();
    if (thread?.activeRun != null) return true;
    return liveCoordinatorInputs(db, runThreadId).length > 0;
  }
  if (row.todoId === null) return false;
  const task = db
    .select({ latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(eq(todo.id, row.todoId))
    .get();
  if (!task?.latestBuildId) return false;
  if (mergingBuildsOf(db).has(task.latestBuildId)) return true;
  const activeWorker = db
    .select({ status: session.status })
    .from(session)
    .where(and(eq(session.id, task.latestBuildId), eq(session.kind, 'worker')))
    .get();
  return (
    activeWorker !== undefined &&
    (ACTIVE_WORKER_SLOT_STATUSES as readonly string[]).includes(activeWorker.status)
  );
}

function buildTodoScheduleRecord(
  row: ScheduleRow,
  todoRow: TodoRow,
  projectRow: ProjectRow | undefined,
  running?: boolean,
): ScheduleRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    todoId: row.todoId,
    chiefThreadId: null,
    machineId: row.machineId,
    modelChoice: row.modelChoice ?? null,
    reportThreadId: row.reportThreadId ?? null,
    maxRunMs: row.maxRunMs ?? null,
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
    ...(running !== undefined ? { running } : {}),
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
  running?: boolean,
): ScheduleRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    projectId: row.projectId,
    todoId: null,
    chiefThreadId: row.chiefThreadId,
    machineId: row.machineId,
    modelChoice: row.modelChoice ?? null,
    reportThreadId: row.reportThreadId ?? null,
    maxRunMs: row.maxRunMs ?? null,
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
    ...(running !== undefined ? { running } : {}),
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
    return buildTodoScheduleRecord(row, todoRow, projectRow, isScheduleTargetRunning(deps.db, row));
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
  return buildThreadScheduleRecord(
    row,
    threadRow,
    projectRow,
    isScheduleTargetRunning(deps.db, row),
  );
}

function runningScheduleIds(
  db: Db,
  rows: readonly ScheduleRow[],
  todosById: ReadonlyMap<string, TodoRow>,
): Set<string> {
  const running = new Set<string>();
  const merging = mergingBuildsOf(db);
  const runThreadToScheduleIds = new Map<string, string[]>();
  const buildIdToScheduleIds = new Map<string, string[]>();
  for (const row of rows) {
    if (row.chiefThreadId !== null) {
      const runThreadId = chiefAutomationThreadId(row.id);
      if (merging.has(runThreadId)) {
        running.add(row.id);
        continue;
      }
      const list = runThreadToScheduleIds.get(runThreadId);
      if (list) list.push(row.id);
      else runThreadToScheduleIds.set(runThreadId, [row.id]);
    } else if (row.todoId !== null) {
      const buildId = todosById.get(row.todoId)?.latestBuildId;
      if (!buildId) continue;
      if (merging.has(buildId)) {
        running.add(row.id);
        continue;
      }
      const list = buildIdToScheduleIds.get(buildId);
      if (list) list.push(row.id);
      else buildIdToScheduleIds.set(buildId, [row.id]);
    }
  }
  const runThreadIds = Array.from(runThreadToScheduleIds.keys());
  if (runThreadIds.length > 0) {
    const busyThreads = new Set<string>();
    for (const chunk of chunkIds(runThreadIds)) {
      const matchedThreads = db
        .select({ id: chiefThread.id, activeRun: chiefThread.activeRun })
        .from(chiefThread)
        .where(inArray(chiefThread.id, chunk))
        .all();
      for (const t of matchedThreads) {
        if (t.activeRun != null) busyThreads.add(t.id);
      }
    }
    const candidateInputThreads = new Set<string>();
    for (const chunk of chunkIds(runThreadIds.filter((id) => !busyThreads.has(id)))) {
      const matchedInputs = db
        .select({ threadId: coordinatorInput.threadId })
        .from(coordinatorInput)
        .where(
          and(
            inArray(coordinatorInput.threadId, chunk),
            inArray(coordinatorInput.state, ['pending', 'consumed']),
          ),
        )
        .all();
      for (const inp of matchedInputs) candidateInputThreads.add(inp.threadId);
    }
    for (const tid of candidateInputThreads) {
      if (liveCoordinatorInputs(db, tid).length > 0) busyThreads.add(tid);
    }
    for (const tid of busyThreads) {
      for (const sid of runThreadToScheduleIds.get(tid) ?? []) running.add(sid);
    }
  }
  const buildIds = Array.from(buildIdToScheduleIds.keys());
  if (buildIds.length > 0) {
    for (const chunk of chunkIds(buildIds)) {
      const workers = db
        .select({ id: session.id, status: session.status })
        .from(session)
        .where(and(inArray(session.id, chunk), eq(session.kind, 'worker')))
        .all();
      for (const w of workers) {
        if ((ACTIVE_WORKER_SLOT_STATUSES as readonly string[]).includes(w.status)) {
          for (const sid of buildIdToScheduleIds.get(w.id) ?? []) running.add(sid);
        }
      }
    }
  }
  return running;
}

export function listSchedules(deps: ScheduleDeps, teamId: string): ScheduleRecord[] {
  const rows = deps.db
    .select()
    .from(schedule)
    .where(and(eq(schedule.teamId, teamId), outsideArchivedProject(deps.db, schedule.projectId)))
    .orderBy(desc(schedule.lastRunAt), desc(schedule.createdAt), asc(schedule.id))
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

  const runningIds = runningScheduleIds(deps.db, rows, todosById);
  const records: ScheduleRecord[] = [];
  for (const row of rows) {
    if (row.todoId !== null) {
      const todoRow = todosById.get(row.todoId);
      if (!todoRow) continue;
      const projectRow =
        todoRow.projectId !== null ? projectsById.get(todoRow.projectId) : undefined;
      records.push(buildTodoScheduleRecord(row, todoRow, projectRow, runningIds.has(row.id)));
      continue;
    }
    if (row.chiefThreadId === null) continue;
    const threadRow = threadsById.get(row.chiefThreadId);
    if (!threadRow) continue;
    const projectRow =
      threadRow.projectId !== null ? projectsById.get(threadRow.projectId) : undefined;
    records.push(buildThreadScheduleRecord(row, threadRow, projectRow, runningIds.has(row.id)));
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

function assertScheduleTargetActive(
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

function assertValidScheduleReportThreadId(
  db: Db,
  teamId: string,
  reportThreadId: string | null,
): void {
  if (reportThreadId === null) return;
  if (isChiefSideThreadId(reportThreadId)) {
    throw new HttpError(400, 'report thread cannot be a side thread');
  }
  const threadRow = db
    .select({ id: chiefThread.id, teamId: chiefThread.teamId, archivedAt: chiefThread.archivedAt })
    .from(chiefThread)
    .where(eq(chiefThread.id, reportThreadId))
    .get();
  if (!threadRow || threadRow.teamId !== teamId) {
    throw new HttpError(404, `report thread ${reportThreadId} not found`);
  }
  if (threadRow.archivedAt !== null) {
    throw new HttpError(400, 'report thread is archived');
  }
}

function assertValidScheduleMachineId(db: Db, teamId: string, machineId: string | null): void {
  if (machineId === null) return;
  const row = db
    .select({ id: machine.id, teamId: machine.teamId })
    .from(machine)
    .where(eq(machine.id, machineId))
    .get();
  if (!row || row.teamId !== teamId) {
    throw new HttpError(404, `machine ${machineId} not found`);
  }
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
    if (input.kind === 'event' && input.triggerSpec?.topic === 'todo.build.completed') {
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
  const machineId = input.machineId ?? null;
  const modelChoice = input.modelChoice ?? null;
  const reportThreadId = input.reportThreadId ?? null;
  const maxRunMs = input.maxRunMs ?? null;
  assertValidScheduleMachineId(deps.db, input.teamId, machineId);
  assertValidScheduleReportThreadId(deps.db, input.teamId, reportThreadId);
  assertScheduleTargetActive(deps.db, input.teamId, { todoId, chiefThreadId, projectId });
  const tz = input.tz ?? ownerTimeZone(deps.db, input.teamId);
  assertValidTimezone(tz);
  const now = nowMs();
  const id = newRecordId();
  const at = input.at ?? null;
  const cron = cronExpressionFor(input.kind, at, tz, input.cron ?? null);
  if (!isWorkerSchedule(input.createdBy)) {
    assertMinimumScheduleInterval({ kind: input.kind, at, tz, cron }, now);
  }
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
    machineId,
    modelChoice,
    reportThreadId,
    maxRunMs,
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
    lastWebhookPayload: null,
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
  const machineId = input.machineId !== undefined ? input.machineId : existing.machineId;
  const modelChoice = input.modelChoice !== undefined ? input.modelChoice : existing.modelChoice;
  const reportThreadId =
    input.reportThreadId !== undefined ? input.reportThreadId : existing.reportThreadId;
  const maxRunMs = input.maxRunMs !== undefined ? input.maxRunMs : existing.maxRunMs;
  assertValidScheduleMachineId(deps.db, input.teamId, machineId);
  assertValidScheduleReportThreadId(deps.db, input.teamId, reportThreadId);
  assertScheduleTargetActive(deps.db, input.teamId, existing);
  const nextPrompt = input.prompt ?? existing.prompt;
  if (
    existing.chiefThreadId !== null &&
    input.kind === 'event' &&
    input.triggerSpec?.topic === 'todo.build.completed'
  ) {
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
  if (!isWorkerSchedule(existing.createdBy)) {
    assertMinimumScheduleInterval({ kind: input.kind, at, tz, cron }, now);
  }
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
  const webhookPatch =
    !isWebhook || webhook !== null
      ? {
          webhookTokenHash: webhook?.hash ?? null,
          webhookMasked: webhook?.masked ?? null,
          webhookDeliveries: webhook !== null ? [] : null,
          webhookLastUsedAt: null,
          lastWebhookPayload: null,
        }
      : {};
  deps.db.transaction(() => {
    deps.db
      .update(schedule)
      .set({
        machineId,
        modelChoice,
        reportThreadId,
        maxRunMs,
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
          ? { lastTriggerKey: null, lastWebhookPayload: null }
          : !enabled || timingChanged
            ? { lastTriggerKey: clearManualTriggerKeySql(), lastWebhookPayload: null }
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

function reenableSchedule(deps: ScheduleDeps, id: string, now = nowMs()): ScheduleRow | null {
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
        ...(isTriggerKind(row.kind) ? { lastWebhookPayload: null } : {}),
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
