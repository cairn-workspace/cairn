import type { ChiefWatch, Phase, ThreadReportContent, TodoRecord } from '@cairn/shared';
import {
  CHIEF_WATCH_REASON_DISPATCH,
  DELIVERABLES_MESSAGE_PREFIX,
  deliverablesMessageSchema,
  isChiefSideThreadId,
  parseOrchestrationSourceRef,
  redactPostText,
  redactSecrets,
  THREAD_REPORT_LINE_MAX,
} from '@cairn/shared';
import { otlpTraceIdOfStep } from '@cairn/shared/otel';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import {
  build,
  chief,
  chiefMessage,
  chiefThread,
  message,
  project,
  schedule,
  session,
  todo,
} from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { safeDecodeURIComponent } from '../../lib/safe-uri.js';
import { tidyText } from '../../lib/tidy-text.js';
import { emitLangfuseScore } from '../../runtime-otel.js';
import { deadEndBlocker } from '../blockers.js';
import {
  type ChiefDeps,
  type ChiefRow,
  coordinatorThreadRow,
  ensureChief,
  parseChiefTrigger,
  upsertChiefMessage,
  watchProvenance,
} from '../chief-store.js';
import { wakeCoordinator } from '../coordinator-context.js';
import { liveCoordinatorInputs } from '../coordinator-inputs.js';
import { enqueueCoalescedWorkerWake } from '../oar-worker-wake-coalesce.js';
import { rescheduleOwnershipHandoff } from '../owner-state.js';
import { researchProjectId } from '../projects.js';
import {
  type ReportRef,
  reportAnsweredIn,
  reportLine,
  reportRefCurrent,
  reportRefOfPrompt,
} from '../report-turn.js';
import { getTodo } from '../todo-read.js';
import { insertMessageRow } from '../transcript.js';
import { reportProvenance, turnProvenance } from '../turn-provenance.js';
import {
  extractText,
  getChiefThread,
  pickedProjectOf,
  promptWithPickedProject,
} from './helpers.js';
import { blockerRef, settleWakePrompt, wakeFacts } from './prompts.js';
import { enqueueChiefStep, wakeProvenance } from './steps.js';

export function addChiefWatch(
  deps: ChiefDeps,
  input: {
    teamId: string;
    todo: TodoRecord;
    projectName: string;
    threadId: string;
    reason?: string;
  },
): void {
  appendChiefWatch(deps, ensureChief(deps, input.teamId), input);
}

export function creatingThreadIdOf(
  record: Pick<TodoRecord, 'sourceKind' | 'sourceRef' | 'request'>,
): string | null {
  if (record.sourceKind === 'orchestration') {
    return record.sourceRef !== null
      ? (parseOrchestrationSourceRef(record.sourceRef)?.threadId ?? null)
      : null;
  }
  if (record.sourceKind === 'github-issue-self') {
    const fromRef =
      record.sourceRef !== null
        ? (parseOrchestrationSourceRef(record.sourceRef)?.threadId ?? null)
        : null;
    if (fromRef !== null) return fromRef;
    for (const segment of record.request?.segments ?? []) {
      if (segment.source.kind === 'chat' || segment.source.kind === 'answer') {
        return segment.source.threadId;
      }
    }
  }
  return null;
}

export function rewatchCreatingThread(deps: ChiefDeps, record: TodoRecord): void {
  const threadId = creatingThreadIdOf(record);
  const threadRow = threadId === null ? undefined : getChiefThread(deps, threadId);
  if (threadId === null || threadRow === undefined || threadRow.archivedAt !== null) return;
  const chiefRow = deps.db.select().from(chief).where(eq(chief.id, threadRow.chiefId)).get();
  const projectRow = deps.db
    .select({ name: project.name })
    .from(project)
    .where(eq(project.id, record.projectId))
    .get();
  if (chiefRow === undefined || projectRow === undefined) return;
  appendChiefWatch(deps, chiefRow, {
    todo: record,
    projectName: projectRow.name,
    threadId,
  });
}

function appendChiefWatch(
  deps: { db: Db },
  chiefRow: ChiefRow,
  input: { todo: TodoRecord; projectName: string; threadId: string; reason?: string },
): void {
  if (chiefRow.watches.some((w) => w.todoId === input.todo.id)) return;
  const threadRow = getChiefThread(deps, input.threadId);
  const watch: ChiefWatch = {
    todoId: input.todo.id,
    projectId: input.todo.projectId,
    seqNum: input.todo.seqNum,
    title: input.todo.title,
    projectName: input.projectName,
    phase: input.todo.phase,
    reason: input.reason ?? CHIEF_WATCH_REASON_DISPATCH,
    createdAt: nowMs(),
    threadId: input.threadId,
    threadTitle: threadRow?.title ?? '',
  };
  deps.db
    .update(chief)
    .set({ watches: [...chiefRow.watches, watch] })
    .where(eq(chief.id, chiefRow.id))
    .run();
}

export function restoreChiefWatchForWorkerSession(
  deps: { db: Db },
  input: { teamId: string; sessionId: string; threadId?: string | null | undefined },
): void {
  const linkedTodoRow = deps.db
    .select({ id: todo.id, projectId: todo.projectId })
    .from(todo)
    .where(and(eq(todo.latestBuildId, input.sessionId), eq(todo.teamId, input.teamId)))
    .get();
  if (linkedTodoRow === undefined) return;
  const record = getTodo(deps, linkedTodoRow.id);
  if (record === null) return;
  const sessionRow = deps.db
    .select({ parentChiefThreadId: session.parentChiefThreadId })
    .from(session)
    .where(eq(session.id, input.sessionId))
    .get();
  const watchThreadId = input.threadId ?? sessionRow?.parentChiefThreadId ?? null;
  if (watchThreadId === null) return;
  const threadRow = getChiefThread(deps, watchThreadId);
  if (
    threadRow === undefined ||
    threadRow.archivedAt !== null ||
    threadRow.teamId !== input.teamId
  ) {
    return;
  }
  const chiefRow = deps.db.select().from(chief).where(eq(chief.id, threadRow.chiefId)).get();
  if (chiefRow === undefined) return;
  const projectName =
    (record.projectId !== null
      ? deps.db
          .select({ name: project.name })
          .from(project)
          .where(eq(project.id, record.projectId))
          .get()?.name
      : undefined) ?? 'Research';
  appendChiefWatch(deps, chiefRow, {
    todo: record,
    projectName,
    threadId: watchThreadId,
  });
}

export function removeChiefWatches(deps: ChiefDeps, teamId: string, todoIds: string[]): void {
  const chiefRow = ensureChief(deps, teamId);
  const next = chiefRow.watches.filter((w) => !todoIds.includes(w.todoId));
  if (next.length !== chiefRow.watches.length) {
    deps.db.update(chief).set({ watches: next }).where(eq(chief.id, chiefRow.id)).run();
  }
}

function assistantSummaryOf(db: Db, buildId: string): string | null {
  const rows = db
    .select({ content: message.content })
    .from(message)
    .where(and(eq(message.conversationId, buildId), eq(message.role, 'assistant')))
    .orderBy(desc(message.createdAt), sql`rowid desc`)
    .limit(10)
    .all();
  for (const row of rows) {
    const text = tidyText(String(redactSecrets(extractText(row.content) ?? '').value));
    if (text === '') continue;
    if (text.length <= THREAD_REPORT_LINE_MAX) return text;
    let clipped = '';
    for (const char of text) {
      if (clipped.length + char.length > THREAD_REPORT_LINE_MAX - 1) break;
      clipped += char;
    }
    return `${clipped}…`;
  }
  return null;
}

function reportLineOf(deps: ChiefDeps, todoRecord: TodoRecord): string | null {
  if (todoRecord.latestBuildId === null) return null;
  const line = deps.db
    .select({ line: build.reportLine })
    .from(build)
    .where(eq(build.id, todoRecord.latestBuildId))
    .get()?.line;
  return line === undefined || line === null || line === ''
    ? assistantSummaryOf(deps.db, todoRecord.latestBuildId)
    : line;
}

function insertThreadReport(
  deps: ChiefDeps,
  threadId: string,
  todoRecord: TodoRecord,
  phase: ThreadReportContent['phase'],
  options: { wakeStepId?: string; line?: string } = {},
): void {
  const line = options.line ?? reportLineOf(deps, todoRecord);
  const mirror = {
    kind: 'thread-report',
    todoId: todoRecord.id,
    ...(todoRecord.latestBuildId !== null ? { buildId: todoRecord.latestBuildId } : {}),
    phase,
    seqNum: todoRecord.seqNum,
    title: todoRecord.title,
    ...(line !== null ? { line } : {}),
  } satisfies ThreadReportContent;
  const content = {
    ...mirror,
    ...(options.wakeStepId !== undefined ? { wakeStepId: options.wakeStepId } : {}),
  } satisfies ThreadReportContent;
  const report = {
    id: newRecordId(),
    threadId,
    role: 'system' as const,
    content: JSON.stringify(content),
    projectId: todoRecord.projectId,
    createdAt: nowMs(),
  };
  const stored = deps.db.transaction((tx) => {
    const rows = tx
      .select({ content: chiefMessage.content })
      .from(chiefMessage)
      .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'system')))
      .all();
    const buildId = todoRecord.latestBuildId;
    const exists = rows.some((row) => {
      if (typeof row.content !== 'string') return false;
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.content);
      } catch {
        return false;
      }
      if (parsed === null || typeof parsed !== 'object') return false;
      const c = parsed as Record<string, unknown>;
      return (
        c.kind === 'thread-report' &&
        c.todoId === todoRecord.id &&
        c.phase === phase &&
        (typeof c.buildId === 'string' ? c.buildId : null) === (buildId ?? null)
      );
    });
    if (exists) return null;
    return upsertChiefMessage(tx, report);
  });
  if (stored) deps.convHub?.publishMessage(stored.threadId, stored);
}

function isWatched(chiefs: ChiefRow[], todoId: string): boolean {
  return chiefs.some((chiefRow) => chiefRow.watches.some((w) => w.todoId === todoId));
}

function watchedThreadIds(chiefs: ChiefRow[], deps: ChiefDeps, todoId: string): string[] {
  return [
    ...new Set(
      chiefs.flatMap((chiefRow) =>
        chiefRow.watches
          .filter((w) => w.todoId === todoId && getChiefThread(deps, w.threadId))
          .map((w) => w.threadId),
      ),
    ),
  ];
}

function researchAsker(record: TodoRecord): string | null {
  if (
    record.projectId !== researchProjectId(record.teamId) ||
    record.sourceKind !== 'orchestration' ||
    record.sourceRef === null
  )
    return null;
  return parseOrchestrationSourceRef(record.sourceRef)?.threadId ?? null;
}

function isLiveThread(deps: ChiefDeps, threadId: string): boolean {
  return getChiefThread(deps, threadId)?.archivedAt === null;
}

function unwatchedReportThread(deps: ChiefDeps, record: TodoRecord): string | null {
  const asker = researchAsker(record);
  if (asker === null) return coordinatorThreadRow(deps, ensureChief(deps, record.teamId)).id;
  return isLiveThread(deps, asker) ? asker : null;
}

export function postThreadReport(
  deps: ChiefDeps,
  todoRecord: TodoRecord,
  phase: ThreadReportContent['phase'],
  line?: string,
): void {
  const options = line !== undefined ? { line } : {};
  const chiefs = deps.db.select().from(chief).where(eq(chief.teamId, todoRecord.teamId)).all();
  if (!isWatched(chiefs, todoRecord.id)) {
    const target = unwatchedReportThread(deps, todoRecord);
    if (target !== null) insertThreadReport(deps, target, todoRecord, phase, options);
    return;
  }
  for (const chiefRow of chiefs) {
    for (const watch of chiefRow.watches) {
      if (watch.todoId === todoRecord.id && getChiefThread(deps, watch.threadId)) {
        insertThreadReport(deps, watch.threadId, todoRecord, phase, options);
      }
    }
  }
}

export function triggerChiefWakes(
  deps: ChiefDeps,
  todoRecord: TodoRecord,
  to: Phase,
  options: { silentSettleThreadId?: string } = {},
): void {
  if (to !== 'done' && to !== 'failed') return;
  if (to === 'failed' && todoRecord.retry?.state === 'scheduled') return;
  const chiefs = deps.db.select().from(chief).where(eq(chief.teamId, todoRecord.teamId)).all();
  if (to === 'failed') {
    postThreadReport(deps, todoRecord, to);
    // One thread is already woken by the caller (OAR status sync) or ownership
    // handoff; every other watcher folds into that same coalesced failure wake
    // instead of opening its own turn.
    const alreadyWokenThreadId = ownershipWakeThread(deps, todoRecord);
    for (const threadId of watchedThreadIds(chiefs, deps, todoRecord.id)) {
      if (threadId === alreadyWokenThreadId || threadId === options.silentSettleThreadId) continue;
      enqueueCoalescedWorkerWake(deps, threadId, {
        todoId: todoRecord.id,
        sessionId: todoRecord.latestBuildId ?? '',
        status: 'failed',
        body: wakeFacts('failed', todoRecord, null),
        scopeProjectId: todoRecord.projectId,
      });
    }
    removeChiefWatches(deps, todoRecord.teamId, [todoRecord.id]);
    return;
  }
  const watched = isWatched(chiefs, todoRecord.id);
  const targets = watched
    ? watchedThreadIds(chiefs, deps, todoRecord.id)
    : (() => {
        const target = unwatchedReportThread(deps, todoRecord);
        return target === null ? [] : [target];
      })();
  for (const threadId of targets) {
    if (
      reportAnsweredIn(deps.db, threadId, todoRecord) ||
      options.silentSettleThreadId === threadId
    ) {
      insertThreadReport(deps, threadId, todoRecord, to);
      continue;
    }
    if (!watched) {
      const wakeStepId = newRecordId();
      insertThreadReport(deps, threadId, todoRecord, to, { wakeStepId });
      enqueueChiefStep(deps, threadId, {
        id: wakeStepId,
        prompt: settleWakePrompt(deps.db, todoRecord),
        trigger: 'settle',
        provenance: watchProvenance(todoRecord.id),
        ownerMessageIds: [],
        turnOrigin: 'woken',
        scopeProjectId: todoRecord.projectId,
      });
      continue;
    }
    // Every watcher of the same fan-out shares one coalesced settle wake, so
    // completing N sibling todos wakes it once instead of N times.
    const { stepId: wakeStepId } = enqueueCoalescedWorkerWake(deps, threadId, {
      todoId: todoRecord.id,
      sessionId: todoRecord.latestBuildId ?? '',
      status: 'completed',
      body: settleWakePrompt(deps.db, todoRecord),
      scopeProjectId: todoRecord.projectId,
    });
    insertThreadReport(deps, threadId, todoRecord, to, { wakeStepId });
  }
  if (watched) removeChiefWatches(deps, todoRecord.teamId, [todoRecord.id]);
}

function ownershipWakeThread(deps: ChiefDeps, todoRecord: TodoRecord): string {
  const chiefs = deps.db.select().from(chief).where(eq(chief.teamId, todoRecord.teamId)).all();
  for (const chiefRow of chiefs) {
    for (const watch of chiefRow.watches) {
      if (watch.todoId === todoRecord.id && getChiefThread(deps, watch.threadId)) {
        return watch.threadId;
      }
    }
  }
  return coordinatorThreadRow(deps, ensureChief(deps, todoRecord.teamId)).id;
}

export function enqueueWorkerHandBackWake(
  deps: ChiefDeps,
  row: { id: string },
  detail: { reason: string; followUp?: string },
): string | null {
  const record = getTodo(deps, row.id);
  if (record === null) return null;
  const threadId = ownershipWakeThread(deps, record);
  const parts = [detail.reason];
  if (detail.followUp) parts.push(`followUp: ${detail.followUp}`);
  return enqueueChiefStep(deps, threadId, {
    prompt: wakeFacts('hand_back', record, parts.filter(Boolean).join('; ')),
    trigger: 'wake',
    provenance: watchProvenance(record.id),
    ownerMessageIds: [],
    turnOrigin: 'woken',
    scopeProjectId: record.projectId,
  });
}

export function enqueueOwnershipWake(
  deps: ChiefDeps,
  row: { id: string },
  reason: 'failed' | 'blocked',
): string | null {
  const record = getTodo(deps, row.id);
  if (record === null) return null;
  const threadId = ownershipWakeThread(deps, record);
  if (reason === 'blocked') {
    const blocker = deadEndBlocker(deps.db, { blockedBy: record.blockedBy ?? null });
    return enqueueChiefStep(deps, threadId, {
      prompt: wakeFacts(
        'blocked',
        record,
        blocker === null ? null : `${blockerRef(deps.db, blocker.id)}（${blocker.phase}）`,
      ),
      trigger: 'wake',
      provenance: watchProvenance(record.id),
      ownerMessageIds: [],
      turnOrigin: 'woken',
      scopeProjectId: record.projectId,
    });
  }
  const buildId = record.latestBuildId;
  return enqueueChiefStep(deps, threadId, {
    prompt: wakeFacts(
      'failed',
      record,
      buildId === null
        ? null
        : (deps.db.select().from(build).where(eq(build.id, buildId)).get()?.errorMessage ?? null),
    ),
    trigger: 'failed',
    provenance: watchProvenance(record.id),
    ownerMessageIds: [],
    turnOrigin: 'woken',
    scopeProjectId: record.projectId,
  });
}

function gateDeliverableLines(db: Db, buildId: string | null): string | null {
  if (buildId === null) return null;
  const row = db
    .select({ content: message.content })
    .from(message)
    .where(eq(message.id, `${DELIVERABLES_MESSAGE_PREFIX}${buildId}`))
    .get();
  if (row === undefined) return null;
  try {
    const raw = typeof row.content === 'string' ? JSON.parse(row.content) : row.content;
    const parsed = deliverablesMessageSchema.safeParse(raw);
    if (!parsed.success || parsed.data.items.length === 0) return null;
    return [
      'Deliverables:',
      ...parsed.data.items.map(
        (item) =>
          `Deliverable attachmentId=${encodeURIComponent(item.attachmentId)} kind=${item.kind} name=${encodeURIComponent(item.name)} token=${item.attachmentToken}`,
      ),
    ].join('\n');
  } catch {
    return null;
  }
}

function enqueueGateWake(
  deps: ChiefDeps,
  threadId: string,
  record: TodoRecord,
  retry: boolean,
  id: string,
  report: ReportRef | null,
): string {
  const facts = wakeFacts(report === null ? 'gate' : 'report', record, null);
  const deliverables = gateDeliverableLines(deps.db, record.latestBuildId);
  const metadata = `Gate todo=${encodeURIComponent(record.id)} build=${encodeURIComponent(record.latestBuildId ?? '')} phase=${record.phase} attempt=${retry ? 1 : 0}`;
  const body = [facts, deliverables, report === null ? null : reportLine(report), metadata]
    .filter((part) => part !== null)
    .join('\n');
  enqueueChiefStep(deps, threadId, {
    id,
    prompt: body,
    trigger: 'gate',
    provenance: report === null ? watchProvenance(record.id) : reportProvenance(record.id),
    ownerMessageIds: [],
    turnOrigin: 'woken',
    scopeProjectId: record.projectId,
  });
  return id;
}

export function recoverGateWake(
  deps: ChiefDeps,
  failedStep: { id: string; buildId: string; prompt: string | null },
): void {
  if (parseChiefTrigger(failedStep.prompt) !== 'gate') return;
  const match = /\nGate todo=(\S+) build=(\S*) phase=(confirm) attempt=(0|1)$/.exec(
    failedStep.prompt ?? '',
  );
  if (!match?.[1] || match[2] === undefined) return;
  const todoId = safeDecodeURIComponent(match[1]);
  const buildId = safeDecodeURIComponent(match[2]);
  if (todoId === null || buildId === null) return;
  const record = getTodo(deps, todoId);
  const thread = getChiefThread(deps, failedStep.buildId);
  const report = reportRefOfPrompt(failedStep.prompt);
  if (
    !record ||
    !thread ||
    record.teamId !== thread.teamId ||
    record.latestBuildId !== buildId ||
    record.phase !== match[3] ||
    (turnProvenance(failedStep.prompt) === reportProvenance(record.id) &&
      (report === null || !reportRefCurrent(deps.db, report)))
  )
    return;
  if (match[4] === '0') {
    emitLangfuseScore({
      traceId: otlpTraceIdOfStep({
        kind: 'chief',
        buildId: failedStep.buildId,
        stepId: failedStep.id,
      }),
      name: 'turn_retry',
      value: 0,
      comment: `gate_wake_retry:${record.phase}`,
    });
    deps.db.transaction(() => {
      const retryId = enqueueGateWake(deps, thread.id, record, true, newRecordId(), report);
      const row = deps.db.select().from(todo).where(eq(todo.id, record.id)).get();
      if (row?.coordinatorTurn?.stepId !== failedStep.id) return;
      deps.db
        .update(todo)
        .set({ coordinatorTurn: { ...row.coordinatorTurn, stepId: retryId } })
        .where(eq(todo.id, record.id))
        .run();
      rescheduleOwnershipHandoff(deps.db, failedStep.id, retryId);
    });
    return;
  }
  if (record.latestBuildId)
    insertMessageRow(deps, record.latestBuildId, {
      id: newRecordId(),
      role: 'system',
      content: `The ${record.phase} gate needs a person: the Coordinator turn failed again after one retry. Please review the gate in the task details.`,
      createdAt: nowMs(),
    });
}

export interface ScheduleChiefTurnInput {
  scheduleId: string;
  teamId: string;
  threadId: string;
  prompt: string;
  createdBy: string;
  now: number;
  expectedNextRunAt: number | null;
  nextRunAt: number | null;
  recurring: boolean;
}

export function scheduleChiefThreadTurn(
  deps: ChiefDeps,
  input: ScheduleChiefTurnInput,
): 'fired' | 'busy-advanced' | 'busy-wait' | 'archived' | 'deleted' | 'skip' {
  const outcome = deps.db.transaction(
    (tx) => {
      const txDeps: ChiefDeps = { ...deps, db: tx, machineHub: undefined };
      const schedRow = tx.select().from(schedule).where(eq(schedule.id, input.scheduleId)).get();
      if (
        !schedRow?.enabled ||
        schedRow.teamId !== input.teamId ||
        schedRow.chiefThreadId !== input.threadId ||
        schedRow.nextRunAt !== input.expectedNextRunAt
      ) {
        return { kind: 'skip' as const };
      }
      const threadRow = getChiefThread(txDeps, input.threadId);
      if (!threadRow || threadRow.teamId !== input.teamId || isChiefSideThreadId(threadRow.id)) {
        tx.delete(schedule).where(eq(schedule.id, input.scheduleId)).run();
        return { kind: 'deleted' as const };
      }
      if (threadRow.archivedAt !== null) {
        tx.update(schedule)
          .set({ enabled: false, nextRunAt: null, pausedReason: 'Thread archived' })
          .where(eq(schedule.id, input.scheduleId))
          .run();
        return { kind: 'archived' as const };
      }
      const scopedProjectId = schedRow.projectId ?? threadRow.projectId;
      if (scopedProjectId !== null) {
        const proj = tx.select().from(project).where(eq(project.id, scopedProjectId)).get();
        if (!proj || proj.teamId !== input.teamId) {
          tx.delete(schedule).where(eq(schedule.id, input.scheduleId)).run();
          return { kind: 'deleted' as const };
        }
        if (proj.archivedAt !== null) {
          return { kind: 'skip' as const };
        }
      }
      if (liveCoordinatorInputs(tx, threadRow.id).length > 0) {
        tx.update(schedule)
          .set({ nextRunAt: input.recurring ? input.nextRunAt : input.now })
          .where(
            and(
              eq(schedule.id, input.scheduleId),
              input.expectedNextRunAt === null
                ? isNull(schedule.nextRunAt)
                : eq(schedule.nextRunAt, input.expectedNextRunAt),
            ),
          )
          .run();
        return { kind: input.recurring ? ('busy-advanced' as const) : ('busy-wait' as const) };
      }
      const stepId = newRecordId();
      const messageId = newRecordId();
      const updated = tx
        .update(schedule)
        .set({
          lastRunAt: input.now,
          lastRunStatus: 'started',
          lastRunError: null,
          retryNotBefore: null,
          lastRunStepId: stepId,
          nextRunAt: input.recurring ? input.nextRunAt : null,
        })
        .where(
          and(
            eq(schedule.id, input.scheduleId),
            eq(schedule.enabled, true),
            input.expectedNextRunAt === null
              ? isNull(schedule.nextRunAt)
              : eq(schedule.nextRunAt, input.expectedNextRunAt),
          ),
        )
        .run();
      if (updated.changes === 0) return { kind: 'skip' as const };
      tx.insert(chiefMessage)
        .values({
          id: messageId,
          threadId: threadRow.id,
          role: 'user',
          content: redactPostText(input.prompt),
          projectId: threadRow.projectId,
          origin: 'user',
          sentByAgent: null,
          createdAt: input.now,
        })
        .run();
      tx.update(chiefThread)
        .set({ updatedAt: input.now })
        .where(eq(chiefThread.id, threadRow.id))
        .run();
      enqueueChiefStep(txDeps, threadRow.id, {
        id: stepId,
        prompt: promptWithPickedProject(
          pickedProjectOf(tx, input.teamId, threadRow.projectId),
          input.prompt,
        ),
        trigger: 'wake',
        provenance: `schedule:${input.scheduleId}`,
        ownerMessageIds: [],
        turnOrigin: 'woken',
        scopeProjectId: threadRow.projectId,
        deferWake: true,
      });
      return {
        kind: 'fired' as const,
        threadId: threadRow.id,
        teamId: input.teamId,
        message: {
          id: messageId,
          role: 'user' as const,
          content: input.prompt,
          createdAt: input.now,
        },
      };
    },
    { behavior: 'immediate' },
  );
  if (outcome.kind === 'fired') {
    deps.convHub?.publishMessage(outcome.threadId, outcome.message);
    deps.machineHub?.wake(outcome.teamId);
    wakeCoordinator(outcome.threadId);
  }
  return outcome.kind;
}

export function setChiefWake(
  deps: ChiefDeps,
  teamId: string,
  input: { at: number; note?: string; todoId?: string; threadId: string },
): Record<string, unknown> {
  const chiefRow = ensureChief(deps, teamId);
  const wake = {
    id: newRecordId(),
    at: input.at,
    note: input.note ?? null,
    todoId: input.todoId ?? null,
    threadId: input.threadId,
    createdAt: nowMs(),
  };
  deps.db
    .update(chief)
    .set({ wakes: [...chiefRow.wakes, wake] })
    .where(eq(chief.id, chiefRow.id))
    .run();
  return wake;
}

export function clearChiefWake(deps: ChiefDeps, teamId: string, wakeId: string): boolean {
  const chiefRow = ensureChief(deps, teamId);
  const next = chiefRow.wakes.filter((w) => w.id !== wakeId);
  if (next.length === chiefRow.wakes.length) return false;
  deps.db.update(chief).set({ wakes: next }).where(eq(chief.id, chiefRow.id)).run();
  return true;
}

export function fireDueChiefWakes(deps: ChiefDeps, now: number): void {
  const chiefs = deps.db.select().from(chief).all();
  const failures: unknown[] = [];
  for (const chiefRow of chiefs) {
    const due = chiefRow.wakes.filter((w) => typeof w.at === 'number' && w.at <= now);
    for (const wake of due) {
      try {
        fireChiefWake(deps, chiefRow.id, chiefRow.teamId, wake);
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failures.length > 0) throw failures[0];
}

function fireChiefWake(
  deps: ChiefDeps,
  chiefId: string,
  teamId: string,
  wake: (typeof chief.$inferSelect)['wakes'][number],
): void {
  const note = typeof wake.note === 'string' ? wake.note : '约定时间已到';
  deps.db.transaction(() => {
    const current = deps.db.select().from(chief).where(eq(chief.id, chiefId)).get();
    if (!current?.wakes.some((w) => w.id === wake.id)) return;
    deps.db
      .update(chief)
      .set({ wakes: current.wakes.filter((w) => w.id !== wake.id) })
      .where(eq(chief.id, chiefId))
      .run();
    enqueueChiefStep(deps, String(wake.threadId), {
      prompt: `${note}。请回头核实相关任务状态；只有需要用户知道或决定时，才用 notify_user 或 ask_user 告诉用户。`,
      trigger: 'wake',
      provenance: wakeProvenance(String(wake.id)),
      ownerMessageIds: [],
      turnOrigin: 'woken',
      scopeProjectId: wakeTodoProjectId(deps.db, teamId, wake.todoId),
    });
  });
}

function wakeTodoProjectId(db: Db, teamId: string, todoId: unknown): string | null {
  if (typeof todoId !== 'string') return null;
  return (
    db
      .select({ projectId: todo.projectId })
      .from(todo)
      .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
      .get()?.projectId ?? null
  );
}
