import {
  type GitReceipt,
  gitReceiptOfStreamPayload,
  inputOriginSchema,
  inputRepeatFilter,
  inputSenderOf,
  isQuotaContinueOrigin,
  type OarSessionStatus,
  parseWorkerHandBack,
  redactSecrets,
  type StreamRecord,
  SYSTEM_INPUT,
  stripWorkerHandBackLines,
  type TaskShip,
  type TodoRecord,
  workspaceCheckoutOfStreamPayload,
} from '@cairn/shared';
import { and, eq, gte, like } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, coordinatorInput, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { advanceMergeQueueOfSession, endMerge } from '../../runtime/tasks/task-ship.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import { writeTodoPhase } from '../../runtime/tasks/todo-writers.js';
import { settleLandedWaitingMergeTodo } from '../../state/projects/main-catch-up.js';
import type { TeamStreamHub } from '../../system/events.js';
import {
  type ChiefDeps,
  coordinatorThreadRow,
  ensureChief,
} from '../coordinator/coordinator-store.js';
import { baseBranchOf, shipLandedOnBase } from '../coordinator/delivery-fact.js';
import { getChiefThread } from '../coordinator/helpers.js';
import { postThreadReport, removeChiefWatches } from '../coordinator/service.js';
import type { OarStreamStore } from './oar-stream-store.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import { enqueueCoalescedWorkerWake } from './oar-worker-wake-coalesce.js';
import { parseWorkerNeedsOwner } from './worker-hand-back.js';

export const OAR_WORKER_RESULT_MAX_CHARS = 12_000;

function isProtectedEmptyReceipt(receipt: GitReceipt): boolean {
  return (
    receipt.reason === 'commit_failed' ||
    receipt.detail?.includes('file list unavailable') === true ||
    receipt.detail?.includes('auto-commit failed') === true
  );
}

export function isZeroFileNoChangeReceipt(receipt: GitReceipt | null): boolean {
  if (receipt === null || receipt.headSha === null) return false;
  if (receipt.files.length > 0 || isProtectedEmptyReceipt(receipt)) return false;
  if (receipt.reason === 'no_changes') return true;
  return receipt.reason === null && receipt.ship === undefined;
}

export function gitReceiptHasChanges(receipt: GitReceipt | null): boolean {
  if (receipt === null || receipt.headSha === null) return false;
  if (receipt.reason === 'no_changes' || receipt.reason === 'repo_missing') return false;
  if (receipt.files.length > 0) return true;
  return receipt.ahead > 0 && isProtectedEmptyReceipt(receipt);
}

export function latestGitReceiptEntry(
  records: readonly StreamRecord[],
): { receipt: GitReceipt; at: number } | null {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = records[index];
    if (record?.kind !== 'tool') continue;
    const receipt = gitReceiptOfStreamPayload(record.payload);
    if (receipt !== null) return { receipt, at: record.at };
  }
  return null;
}
export function receiptLandedOnBase(
  receipt: GitReceipt | null,
  baseBranch: string,
  hadChanges = false,
): boolean {
  if (receipt === null) return false;
  if (receipt.ship !== undefined) return shipLandedOnBase(receipt.ship, baseBranch);
  if (receipt.reason !== null && receipt.reason !== 'no_changes') return false;
  if (receipt.branch === baseBranch && receipt.pushed) {
    return receipt.ahead === 0 || receipt.detail?.includes(`merged into ${baseBranch}`) === true;
  }
  return receipt.ahead === 0 && receipt.headSha !== null && hadChanges;
}

export function hasUnmergedRepoChanges(input: {
  latestReceipt: { receipt: GitReceipt; at: number } | null;
  settledShip: TaskShip | null;
  hasRecordedChanges: boolean;
  baseBranch: string;
}): boolean {
  const { latestReceipt, settledShip, hasRecordedChanges, baseBranch } = input;
  const receipt = latestReceipt?.receipt ?? null;
  const receiptHasChanges = gitReceiptHasChanges(receipt);
  if (isZeroFileNoChangeReceipt(receipt)) return false;
  if (!receiptHasChanges && !hasRecordedChanges) return false;
  if (settledShip === null || !shipLandedOnBase(settledShip, baseBranch)) {
    return !receiptLandedOnBase(receipt, baseBranch, hasRecordedChanges);
  }
  if (latestReceipt === null || latestReceipt.receipt.ship !== undefined) return false;
  if (!receiptHasChanges) return false;
  if (settledShip.headSha !== undefined && latestReceipt.receipt.headSha === settledShip.headSha) {
    return false;
  }
  return latestReceipt.at > settledShip.at;
}
export function reconcileLandedWaitingMergeTodos(deps: {
  db: Db;
  store: OarStreamStore;
  hub?: Pick<TeamStreamHub, 'publishTodoDoc'> | undefined;
  teamId?: string;
}): number {
  const rows = deps.db
    .select()
    .from(todo)
    .where(eq(todo.phase, 'waiting_merge'))
    .all()
    .filter(
      (row) =>
        row.archivedAt === null &&
        row.hasChanges &&
        row.latestBuildId !== null &&
        (deps.teamId === undefined || row.teamId === deps.teamId),
    );
  let settled = 0;
  for (const row of rows) {
    const sessionId: string = row.latestBuildId as string;
    const records = deps.store.readAll(sessionId);
    const receipt = latestGitReceiptEntry(records)?.receipt ?? null;
    const hadChanges =
      row.hasChanges ||
      records.some((record) => {
        const receiptOfRecord = gitReceiptOfStreamPayload(record.payload);
        return receiptOfRecord !== null && gitReceiptHasChanges(receiptOfRecord);
      });
    if (receiptLandedOnBase(receipt, baseBranchOf(deps.db, row.projectId), hadChanges)) {
      if (settleLandedWaitingMergeTodo(deps, sessionId)) settled += 1;
      continue;
    }
    if (isZeroFileNoChangeReceipt(receipt)) {
      if (settleLandedWaitingMergeTodo(deps, sessionId, { clearHasChanges: true })) settled += 1;
    }
  }
  return settled;
}

export function wakeUnlessQuiet(
  deps: Pick<OarWorkerTodoSyncDeps, 'quietWakes'> &
    Parameters<typeof enqueueCoalescedWorkerWake>[0],
  threadId: string,
  wake: Parameters<typeof enqueueCoalescedWorkerWake>[2],
): { stepId?: string } {
  if (deps.quietWakes === true) return {};
  return enqueueCoalescedWorkerWake(deps, threadId, wake);
}

const HEAD_RATIO = 0.75;

export interface OarWorkerTodoSyncDeps extends ChiefDeps {
  store: OarStreamStore;
  attachmentsDir?: string;
  homeDir?: string | null;
  dataDir?: string;
  wakeCoalesceMs?: number;
  dispatchDeps?: OarWorkerDispatchDeps;
  quietWakes?: boolean;
}

export function endMergeTurn(deps: OarWorkerTodoSyncDeps, sessionId: string): void {
  endMerge(deps, sessionId);
  if (deps.dispatchDeps !== undefined) advanceMergeQueueOfSession(deps.dispatchDeps, sessionId);
}

export type OarWorkerTerminalStatus =
  'active' | 'completed' | 'failed' | 'rate_limited' | 'interrupted' | 'disposed';

export function todoPhaseForWorkerSessionStatus(
  status: OarSessionStatus,
): 'building' | 'done' | 'failed' | 'stopped' | null {
  switch (status) {
    case 'active':
      return 'building';
    case 'completed':
      return 'done';
    case 'failed':
    case 'rate_limited':
    case 'interrupted':
      return 'failed';
    case 'disposed':
      return 'stopped';
    case 'opening':
    case 'stopping':
    case 'warm_idle':
    case 'waiting_approval':
    case 'waiting_question':
    case 'needs_attention':
    case 'parked_offline':
      return null;
  }
}

export function linkedTodo(db: Db, sessionId: string) {
  return db.select().from(todo).where(eq(todo.latestBuildId, sessionId)).get();
}

/** The Coordinator has this completion; the task stays open until it is done with it. */
export function completionWasAnnounced(db: Db, todoId: string, completedAt: number): boolean {
  return (
    db
      .select({ id: coordinatorInput.id })
      .from(coordinatorInput)
      .where(
        and(
          like(coordinatorInput.content, `%provenance=watch:${todoId}%`),
          gte(coordinatorInput.createdAt, completedAt),
        ),
      )
      .get() !== undefined
  );
}

export function joinAssistantText(records: readonly StreamRecord[]): string {
  return records
    .filter((record) => record.kind === 'assistant')
    .map((record) => {
      const payload = record.payload as { text?: unknown };
      return typeof payload.text === 'string' ? payload.text : '';
    })
    .join('')
    .trim();
}

export function recordsForEpoch(
  records: readonly StreamRecord[],
  targetRunEpoch?: number,
): readonly StreamRecord[] {
  if (targetRunEpoch !== undefined) {
    return records.filter((rec) => rec.runEpoch === targetRunEpoch);
  }
  let maxEpoch = -Infinity;
  for (const rec of records) {
    if (rec.runEpoch > maxEpoch) maxEpoch = rec.runEpoch;
  }
  return Number.isFinite(maxEpoch) ? records.filter((rec) => rec.runEpoch === maxEpoch) : records;
}

/** Whether the Worker called a tool in this run. What Cairn itself writes as a tool step does not count. */
export function runCalledTool(records: readonly StreamRecord[], targetRunEpoch?: number): boolean {
  return recordsForEpoch(records, targetRunEpoch).some(
    (rec) =>
      rec.kind === 'tool' &&
      gitReceiptOfStreamPayload(rec.payload) === null &&
      workspaceCheckoutOfStreamPayload(rec.payload) === null,
  );
}

export function latestTurnAssistantText(
  records: readonly StreamRecord[],
  targetRunEpoch?: number,
): string | null {
  const scoped = recordsForEpoch(records, targetRunEpoch);
  if (scoped.length === 0) return null;
  let lastUserBoundary = -1;
  for (let i = 0; i < scoped.length; i += 1) {
    if (scoped[i]?.kind === 'user') lastUserBoundary = i;
  }
  const turn = lastUserBoundary >= 0 ? scoped.slice(lastUserBoundary + 1) : scoped;
  let lastToolBoundary = -1;
  for (let i = 0; i < turn.length; i += 1) {
    const rec = turn[i];
    if (rec?.kind === 'tool' && gitReceiptOfStreamPayload(rec.payload) === null) {
      lastToolBoundary = i;
    }
  }
  const afterTool =
    lastToolBoundary >= 0 ? joinAssistantText(turn.slice(lastToolBoundary + 1)) : '';
  if (afterTool !== '') return afterTool;
  const turnAll = joinAssistantText(turn);
  return turnAll === '' ? null : turnAll;
}

export function workerTurnNeedsOwner(
  records: readonly StreamRecord[],
  targetRunEpoch?: number,
): boolean {
  const text = latestTurnAssistantText(records, targetRunEpoch);
  if (parseWorkerHandBack(text)?.scope === 'whole') return false;
  return parseWorkerNeedsOwner(text) !== null;
}

export function assistantTextOf(
  records: readonly StreamRecord[],
  targetRunEpoch?: number,
): string | null {
  return latestTurnAssistantText(records, targetRunEpoch);
}

export function bounded(text: string, sessionId?: string): string {
  const redacted = String(redactSecrets(text).value).trim();
  if (redacted.length <= OAR_WORKER_RESULT_MAX_CHARS) return redacted;
  const headChars = Math.floor(OAR_WORKER_RESULT_MAX_CHARS * HEAD_RATIO);
  const tailChars = OAR_WORKER_RESULT_MAX_CHARS - headChars;
  const omitted = redacted.length - headChars - tailChars;
  const hint = sessionId ? `; inspect_task sessionId=${sessionId} for full output` : '';
  return `${redacted.slice(0, headChars)}\n…(truncated ${omitted} chars${hint})…\n${redacted.slice(-tailChars)}`;
}

export function failureTextOf(
  records: readonly StreamRecord[],
  sessionId?: string,
  targetRunEpoch?: number,
): string | null {
  const scoped = recordsForEpoch(records, targetRunEpoch);
  const error = [...scoped].reverse().find((record) => record.kind === 'error');
  if (error !== undefined) {
    const payload = error.payload as { reason?: unknown; event?: unknown };
    for (const candidate of [payload.reason, payload.event]) {
      if (typeof candidate === 'string' && candidate.trim() !== '') {
        return bounded(candidate, sessionId);
      }
    }
  }
  const assistant = assistantTextOf(scoped, targetRunEpoch);
  const visible = assistant === null ? '' : stripWorkerHandBackLines(assistant);
  return visible === '' ? null : bounded(visible, sessionId);
}

export async function workerRecords(
  deps: Pick<OarWorkerTodoSyncDeps, 'store'>,
  sessionId: string,
): Promise<StreamRecord[]> {
  const page = await deps.store.read({ sessionId, viewKind: 'worker', limit: 1000 });
  return page.records;
}
export function wakeThreadOf(
  deps: ChiefDeps,
  record: TodoRecord,
  parentChiefThreadId?: string | null,
): string {
  for (const chiefRow of deps.db
    .select()
    .from(chief)
    .where(eq(chief.teamId, record.teamId))
    .all()) {
    for (const watch of chiefRow.watches) {
      if (watch.todoId === record.id && getChiefThread(deps, watch.threadId) !== undefined) {
        return watch.threadId;
      }
    }
  }
  const parentThread =
    parentChiefThreadId != null ? getChiefThread(deps, parentChiefThreadId) : undefined;
  if (parentThread !== undefined && parentThread.archivedAt === null) {
    return parentThread.id;
  }
  return coordinatorThreadRow(deps, ensureChief(deps, record.teamId)).id;
}

export interface SurfacedDeliverable {
  readonly id: string;
  readonly fileName: string;
  readonly mimeType?: string | null;
  readonly storageKey: string;
  readonly hasEmbeddedVisualMedia?: boolean | null;
}

export interface SurfacedSessionAttachments {
  readonly deliverables: SurfacedDeliverable[];
  readonly latestCreatedAt: number | null;
}

function isAutomationClientMessageId(clientMessageId: unknown): boolean {
  return (
    typeof clientMessageId === 'string' &&
    (clientMessageId.startsWith('schedule-') || clientMessageId.startsWith('pr-autofix-'))
  );
}

function isAutomationUserPayload(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) return false;
  const record = payload as { origin?: unknown; clientMessageId?: unknown };
  if (isAutomationClientMessageId(record.clientMessageId)) return true;
  const parsed = inputOriginSchema.safeParse(record.origin);
  if (parsed.success) {
    return (
      parsed.data.kind === 'automation' &&
      !isQuotaContinueOrigin(parsed.data) &&
      parsed.data.source !== SYSTEM_INPUT.mainCatchUp.source &&
      parsed.data.source !== SYSTEM_INPUT.worktreeBoundary.source
    );
  }
  return false;
}

/**
 * The inputs of the turn that is being settled. A message that wakes an idle Worker is stored under the
 * run epoch before the one that answers it, so the end of a turn is the border, not the epoch.
 */
export function inputsOfTurn(
  records: readonly StreamRecord[],
  targetRunEpoch?: number,
): readonly unknown[] {
  const isRepeat = inputRepeatFilter();
  let previous: unknown[] = [];
  let current: unknown[] = [];
  let ended = false;
  let worked = false;
  let epoch = -1;
  for (const rec of records) {
    if (targetRunEpoch !== undefined && rec.runEpoch > targetRunEpoch) continue;
    if (rec.runEpoch !== epoch) {
      epoch = rec.runEpoch;
      ended ||= worked;
    }
    const payload = rec.payload as Record<string, unknown> | null;
    if (rec.kind === 'user') {
      const echo = payload?.event === 'user_message' && payload.clientMessageId === undefined;
      if (echo || isRepeat(payload)) continue;
      if (ended) {
        previous = current;
        current = [];
        ended = false;
        worked = false;
      }
      current.push(payload);
    } else if (rec.kind === 'assistant') {
      if (ended) current = [];
      ended = false;
      worked = true;
    } else if (rec.kind === 'lifecycle' && payload?.event === 'turn_ended') {
      const agentPath = payload.agentPath;
      if (Array.isArray(agentPath) && agentPath.length > 0) continue;
      ended = true;
      worked = true;
    }
  }
  return worked ? current : previous;
}

export function isAutomationStartedTurn(
  records: readonly StreamRecord[],
  targetRunEpoch?: number,
  dispatchClientMessageId?: string | null,
): boolean {
  const inputs = inputsOfTurn(records, targetRunEpoch);
  if (inputs.length > 0) return inputs.every(isAutomationUserPayload);
  return (
    (targetRunEpoch === undefined || targetRunEpoch <= 1) &&
    isAutomationClientMessageId(dispatchClientMessageId)
  );
}

export function ownerFollowupTextOf(
  records: readonly StreamRecord[],
  targetRunEpoch?: number,
): string | null {
  if (targetRunEpoch === undefined || targetRunEpoch <= 1) return null;
  const texts = inputsOfTurn(records, targetRunEpoch)
    .filter((payload) => (inputSenderOf(payload) ?? 'owner') === 'owner')
    .map((payload) => {
      const text = (payload as { text?: unknown } | null)?.text;
      return typeof text === 'string' ? text.trim() : '';
    })
    .filter((text) => text !== '');
  return texts.length === 0 ? null : texts.join('\n');
}

export function directTerminalPhase(
  deps: OarWorkerTodoSyncDeps,
  record: TodoRecord,
  to: 'needs_input' | 'waiting_merge' | 'done' | 'building' | 'failed' | 'stopped',
): TodoRecord | null {
  const at = nowMs();
  writeTodoPhase(deps.db, {
    target: { todoId: record.id },
    phase: to,
    phaseAt: at,
    lastRunAt: at,
    nextVersion: record.v + 1,
  });
  const updated = getTodo(deps, record.id);
  if (updated === null) return null;
  deps.hub.publishTodoDoc(updated.teamId, updated);
  if ((to === 'done' || to === 'failed') && deps.quietWakes !== true)
    postThreadReport(deps, updated, to);
  if (to !== 'waiting_merge' && to !== 'needs_input')
    removeChiefWatches(deps, updated.teamId, [updated.id]);
  return updated;
}
