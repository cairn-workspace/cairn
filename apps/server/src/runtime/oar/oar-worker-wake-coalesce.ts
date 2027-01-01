import {
  ACTIVE_WORKER_SLOT_STATUSES,
  type ActiveRun,
  type TaskRequest,
  WATCH_WAKE_HEADER_RE,
} from '@cairn/shared';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { runAfterCommit } from '../../db/commit-effects.js';
import {
  chief,
  chiefThread,
  coordinatorInput,
  imTurnOrigin,
  schedule,
  session,
  todo,
} from '../../db/schema.js';
import { type ChatOrigin, imChatOfTodo } from '../../integrations/im/task-origin.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { wakeCoordinator } from '../coordinator/coordinator-context.js';
import type { ChiefDeps } from '../coordinator/coordinator-store.js';
import {
  DIRECT_MESSAGES_HEAD,
  directThreadMessagesSinceLastTurn,
  getChiefThread,
} from '../coordinator/helpers.js';
import {
  activeChatQuietRemainingMs,
  CONCURRENT_WORKERS_HOLD_CAP_MS,
  evaluateSmartPresence,
  flushHeldUpdatesNow,
  getThreadHoldingUpdates,
  registerHeldWorkerWake,
} from '../coordinator/holding-updates.js';
import { activeWatchTodoIds } from '../coordinator/watch-store.js';
import { restsOnResult } from '../tasks/phase.js';
import { WAKE_PROMPT_PREFIX } from './turn-provenance.js';

export const OAR_COALESCED_WAKE_MAX_CHARS = 24_000;
export const DEFAULT_WAKE_COALESCE_MS = CONCURRENT_WORKERS_HOLD_CAP_MS;

const BLOCK_HEADER_RE =
  /^provenance=(watch:[^\s\n]+)\s+status=(completed|failed|stopped)\n([\s\S]*)$/;
const FOLD_DELIMITER = '\n\n---\n\n';

export interface WorkerWakeEntry {
  readonly todoId: string;
  readonly sessionId: string;
  readonly status: 'completed' | 'failed' | 'stopped';
  readonly body: string;
  readonly scopeProjectId?: string | null;
  readonly createdAt?: number;
}

export interface WorkerWakeCoalesceDeps extends ChiefDeps {
  readonly wakeCoalesceMs?: number;
}

interface WakeBlock {
  readonly provenance: string;
  readonly status: 'completed' | 'failed' | 'stopped';
  readonly body: string;
}

function sameChatOrigin(a: ChatOrigin | null, b: ChatOrigin | null): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  return a.connId === b.connId && a.chatKey === b.chatKey && a.senderId === b.senderId;
}

function parseExistingWatchWake(content: string): {
  directNote: string;
  blocks: WakeBlock[];
} | null {
  const match = WATCH_WAKE_HEADER_RE.exec(content);
  if (match === null) return null;
  const trigger = match[1] as 'settle' | 'failed';
  const topProvenance = match[2] ?? '';
  let rest = content.slice(match[0].length);

  let directNote = '';
  // A wake stored before an update can still carry the Chinese heading.
  if (rest.startsWith(DIRECT_MESSAGES_HEAD) || rest.startsWith('【')) {
    const markerEnd = rest.indexOf('\n\n');
    if (markerEnd >= 0) {
      directNote = rest.slice(0, markerEnd + 2);
      rest = rest.slice(markerEnd + 2);
    }
  }

  const rawParts = rest.split(FOLD_DELIMITER);
  const blocks: WakeBlock[] = [];
  for (const part of rawParts) {
    const blockMatch = BLOCK_HEADER_RE.exec(part);
    if (blockMatch !== null) {
      blocks.push({
        provenance: blockMatch[1] ?? topProvenance,
        status: blockMatch[2] as 'completed' | 'failed' | 'stopped',
        body: blockMatch[3] ?? '',
      });
    } else if (blocks.length === 0 && rawParts.length === 1) {
      blocks.push({
        provenance: topProvenance,
        status: trigger === 'failed' ? 'failed' : 'completed',
        body: part,
      });
    } else {
      return null;
    }
  }
  return blocks.length > 0 ? { directNote, blocks } : null;
}

function clipWakeBlockBody(body: string, budget: number): string {
  if (body.length <= budget) return body;
  const sessionMatch = /inspect_task\s+sessionId=[A-Za-z0-9_-]+/.exec(body);
  const pointer = sessionMatch ? ` (${sessionMatch[0]})` : '';
  const marker = `\n…(truncated${pointer})…\n`;
  if (marker.length >= budget) {
    return marker.trimStart().slice(0, Math.max(budget, marker.length));
  }
  const avail = budget - marker.length;
  const headBudget = Math.floor(avail * 0.55);
  const tailBudget = avail - headBudget;
  return `${body.slice(0, headBudget)}${marker}${tailBudget > 0 ? body.slice(-tailBudget) : ''}`;
}

function formatWakePrompt(directNote: string, blocks: readonly WakeBlock[]): string {
  const ordered = [
    ...blocks.filter((b) => b.status === 'failed'),
    ...blocks.filter((b) => b.status === 'stopped'),
    ...blocks.filter((b) => b.status === 'completed'),
  ];
  const anyFailed = ordered.some((b) => b.status === 'failed');
  const trigger = anyFailed ? 'failed' : 'settle';
  const primaryProvenance = ordered[0]?.provenance ?? 'watch:unknown';
  const header = `${WAKE_PROMPT_PREFIX}${trigger}] provenance=${primaryProvenance}\n${directNote}`;

  if (ordered.length === 1 && ordered[0] !== undefined) {
    const single = `${header}${ordered[0].body}`;
    if (single.length <= OAR_COALESCED_WAKE_MAX_CHARS) return single;
    const avail = Math.max(200, OAR_COALESCED_WAKE_MAX_CHARS - header.length);
    return `${header}${clipWakeBlockBody(ordered[0].body, avail)}`;
  }

  const perBlockOverhead = 64 + FOLD_DELIMITER.length;
  const bodyBudget = Math.max(
    400,
    OAR_COALESCED_WAKE_MAX_CHARS - header.length - ordered.length * perBlockOverhead,
  );
  const perBlockBudget = Math.max(240, Math.floor(bodyBudget / ordered.length));
  const rendered = ordered.map(
    (b) =>
      `provenance=${b.provenance} status=${b.status}\n${clipWakeBlockBody(b.body, perBlockBudget)}`,
  );
  return `${header}${rendered.join(FOLD_DELIMITER)}`;
}

function foldableWatchWake(content: string): ReturnType<typeof parseExistingWatchWake> {
  return content.includes('ownership-handoff') ? null : parseExistingWatchWake(content);
}

export function isWatchWake(content: string): boolean {
  return foldableWatchWake(content) !== null;
}

export function withoutWatchBlocks(content: string, covered: ReadonlySet<string>): string | null {
  const parsed = foldableWatchWake(content);
  if (parsed === null) return null;
  const remaining = parsed.blocks.filter((block) => !covered.has(block.provenance));
  return remaining.length === 0 ? null : formatWakePrompt(parsed.directNote, remaining);
}

export function watchWakeProvenances(content: string): string[] {
  return foldableWatchWake(content)?.blocks.map((block) => block.provenance) ?? [];
}

export function foldWatchWakes(contents: readonly string[]): string | null {
  let directNote = '';
  let blocks: WakeBlock[] = [];
  for (const content of contents) {
    const parsed = foldableWatchWake(content);
    if (parsed === null) return null;
    if (parsed.directNote !== '') directNote = parsed.directNote;
    for (const block of parsed.blocks) {
      blocks = [...blocks.filter((b) => b.provenance !== block.provenance), block];
    }
  }
  return blocks.length === 0 ? null : formatWakePrompt(directNote, blocks);
}

const URGENT_SESSION_STATUSES: ReadonlySet<string> = new Set([
  'waiting_approval',
  'waiting_question',
  'needs_attention',
]);

interface TodoBatchRow {
  readonly id: string;
  readonly sourceTodo: string | null;
  readonly coordinatorTurn: { readonly stepId: string; readonly workKey: string } | null;
  readonly request: TaskRequest | null;
}

interface TodoBatchIdentity {
  readonly turnStepId: string | null;
  readonly sourceTodo: string | null;
  readonly explicitSiblings: ReadonlySet<string>;
  readonly requestKeys: ReadonlySet<string>;
  readonly hasExplicitIdentity: boolean;
}

function todoBatchIdentity(row: TodoBatchRow): TodoBatchIdentity {
  const turnStepId =
    row.coordinatorTurn !== null && row.coordinatorTurn.stepId.trim() !== ''
      ? row.coordinatorTurn.stepId
      : null;
  const sourceTodo =
    row.sourceTodo !== null && row.sourceTodo.trim() !== '' ? row.sourceTodo : null;
  const explicitSiblings = new Set(
    (row.request?.siblings ?? []).filter((id) => typeof id === 'string' && id.trim() !== ''),
  );
  const requestKeys = new Set<string>();
  for (const seg of row.request?.segments ?? []) {
    if (typeof seg.sourceRef === 'string' && seg.sourceRef.trim() !== '') {
      requestKeys.add(`ref:${seg.sourceRef.trim()}`);
    }
    const src = seg.source;
    if (src.kind === 'chat') {
      requestKeys.add(`chat:${src.threadId}:${src.messageId}`);
    } else if (src.kind === 'answer') {
      requestKeys.add(`answer:${src.threadId}:${src.requestId}`);
    } else if (src.kind === 'todo') {
      requestKeys.add(`todo:${src.todoId}`);
    } else if (src.kind === 'edit') {
      requestKeys.add(`edit:${src.userId}:${src.at}`);
    }
  }
  const hasExplicitIdentity =
    turnStepId !== null || sourceTodo !== null || explicitSiblings.size > 0 || requestKeys.size > 0;
  return { turnStepId, sourceTodo, explicitSiblings, requestKeys, hasExplicitIdentity };
}

function isSiblingCandidate(
  currentRow: TodoBatchRow | undefined,
  candidateRow: TodoBatchRow,
): boolean {
  if (currentRow === undefined) return true;
  const cur = todoBatchIdentity(currentRow);
  const cand = todoBatchIdentity(candidateRow);
  if (cur.explicitSiblings.has(candidateRow.id) || cand.explicitSiblings.has(currentRow.id)) {
    return true;
  }
  if (cur.turnStepId !== null && cand.turnStepId !== null && cur.turnStepId === cand.turnStepId) {
    return true;
  }
  if (
    (cur.sourceTodo !== null &&
      (cand.sourceTodo === cur.sourceTodo || candidateRow.id === cur.sourceTodo)) ||
    cand.sourceTodo === currentRow.id
  ) {
    return true;
  }
  for (const key of cur.requestKeys) {
    if (cand.requestKeys.has(key)) return true;
  }
  if (cur.hasExplicitIdentity && cand.hasExplicitIdentity) return false;
  return true;
}

function hasOtherActiveWatchedSibling(
  db: Db,
  threadId: string,
  currentTodoId: string,
  currentTodoRow: TodoBatchRow | undefined,
): boolean {
  const watchedTodoIds: string[] = [];
  for (const chiefRow of db.select({ watches: chief.watches }).from(chief).all()) {
    for (const w of chiefRow.watches) {
      if (w.threadId === threadId && w.todoId !== currentTodoId) {
        watchedTodoIds.push(w.todoId);
      }
    }
  }
  const activeIds = [...activeWatchTodoIds(db, watchedTodoIds)];
  if (activeIds.length === 0) return false;
  const todos = db
    .select({
      id: todo.id,
      phase: todo.phase,
      latestBuildId: todo.latestBuildId,
      sourceTodo: todo.sourceTodo,
      coordinatorTurn: todo.coordinatorTurn,
      request: todo.request,
    })
    .from(todo)
    .where(inArray(todo.id, activeIds))
    .all();
  const siblingTodos = todos.filter((t) => isSiblingCandidate(currentTodoRow, t));
  if (siblingTodos.length === 0) return false;
  const sessionIds = siblingTodos
    .map((t) => t.latestBuildId)
    .filter((id): id is string => id !== null && id !== '');
  const liveSessionIds = new Set(
    sessionIds.length === 0
      ? []
      : db
          .select({ id: session.id, status: session.status })
          .from(session)
          .where(inArray(session.id, sessionIds))
          .all()
          .filter((s) => (ACTIVE_WORKER_SLOT_STATUSES as readonly string[]).includes(s.status))
          .map((s) => s.id),
  );
  return siblingTodos.some(
    (t) =>
      t.phase === 'building' || (t.latestBuildId !== null && liveSessionIds.has(t.latestBuildId)),
  );
}

/**
 * Enqueue a worker completion/failure wake onto `threadId`, folding into an
 * existing unclaimed pending worker-completion `coordinator_input` row when safe
 * and coalescing briefly when active sibling workers are still running.
 */
export function enqueueCoalescedWorkerWake(
  deps: WorkerWakeCoalesceDeps,
  threadId: string,
  entry: WorkerWakeEntry,
): { stepId: string; folded: boolean; deferredMs: number } {
  const threadRow = getChiefThread(deps, threadId);
  if (!threadRow) throw new HttpError(404, `chief thread ${threadId}`);

  const newBlock: WakeBlock = {
    provenance: `watch:${entry.todoId}`,
    status: entry.status,
    body: entry.body,
  };

  let stepId = '';
  let folded = false;
  let wasIdle = false;
  let hasActiveClaimedTurn = false;
  let siblingsActive = false;
  let needsOwnerAction = false;
  let isFailureUrgent = entry.status === 'failed';
  let todoTitle: string | undefined;
  const eventNow = entry.createdAt ?? nowMs();

  const presenceStatus = evaluateSmartPresence(
    deps.db,
    threadRow.userId,
    threadRow.teamId,
    eventNow,
  ).status;
  const quietRemainingMs =
    deps.wakeCoalesceMs === 0 ? 0 : activeChatQuietRemainingMs(deps.db, threadId, eventNow);
  const coalesceMs = deps.wakeCoalesceMs ?? DEFAULT_WAKE_COALESCE_MS;
  const alreadyHeld = getThreadHoldingUpdates(deps.db, threadId, eventNow) !== null;

  deps.db.transaction((tx) => {
    const now = eventNow;
    const incomingOrigin = imChatOfTodo(tx, entry.todoId);
    const currentTodoRow = tx
      .select({
        id: todo.id,
        title: todo.title,
        mode: todo.mode,
        phase: todo.phase,
        latestBuildId: todo.latestBuildId,
        sourceTodo: todo.sourceTodo,
        coordinatorTurn: todo.coordinatorTurn,
        request: todo.request,
      })
      .from(todo)
      .where(eq(todo.id, entry.todoId))
      .get();
    todoTitle = currentTodoRow?.title ?? undefined;
    const lookupSessionId =
      entry.sessionId !== '' ? entry.sessionId : (currentTodoRow?.latestBuildId ?? '');
    const currentSessionStatus =
      lookupSessionId !== ''
        ? (tx
            .select({ status: session.status })
            .from(session)
            .where(eq(session.id, lookupSessionId))
            .get()?.status ?? null)
        : null;
    needsOwnerAction =
      (currentTodoRow?.phase === 'needs_input' && !restsOnResult(currentTodoRow)) ||
      (currentSessionStatus !== null && URGENT_SESSION_STATUSES.has(currentSessionStatus));
    isFailureUrgent = entry.status === 'failed' || currentTodoRow?.phase === 'failed';

    const threadState = tx
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, threadId))
      .get();
    const existingPhase =
      typeof threadState?.activeRun === 'object' &&
      threadState.activeRun !== null &&
      'phase' in threadState.activeRun
        ? (threadState.activeRun as { phase?: unknown }).phase
        : null;
    wasIdle = threadState?.activeRun == null || existingPhase === 'holding_updates';
    siblingsActive = hasOtherActiveWatchedSibling(tx, threadId, entry.todoId, currentTodoRow);

    const activeRunValue = threadState?.activeRun;
    const activeStepId =
      typeof activeRunValue === 'object' && activeRunValue !== null && 'stepId' in activeRunValue
        ? (activeRunValue as { stepId?: unknown }).stepId
        : null;
    const activeStepIdStr = typeof activeStepId === 'string' ? activeStepId : null;
    hasActiveClaimedTurn = activeStepIdStr !== null;

    const candidates = tx
      .select()
      .from(coordinatorInput)
      .where(
        and(
          eq(coordinatorInput.threadId, threadId),
          eq(coordinatorInput.state, 'pending'),
          eq(coordinatorInput.kind, 'initial'),
          isNull(coordinatorInput.conversationId),
        ),
      )
      .orderBy(desc(coordinatorInput.createdAt))
      .all();

    for (const candidate of candidates) {
      if (candidate.conversationId !== null) continue;
      if (
        activeStepIdStr !== null &&
        (candidate.stepId === activeStepIdStr || candidate.id === activeStepIdStr)
      ) {
        continue;
      }
      const parsed = foldableWatchWake(candidate.content);
      if (parsed === null) continue;
      const isScheduled =
        tx
          .select({ id: schedule.id })
          .from(schedule)
          .where(eq(schedule.lastRunStepId, candidate.stepId))
          .get() !== undefined;
      if (isScheduled) continue;

      const existingOriginRow = tx
        .select({
          connId: imTurnOrigin.connId,
          chatKey: imTurnOrigin.chatKey,
          senderId: imTurnOrigin.senderId,
        })
        .from(imTurnOrigin)
        .where(eq(imTurnOrigin.stepId, candidate.stepId))
        .get();
      const existingOrigin: ChatOrigin | null = existingOriginRow ?? null;
      if (!sameChatOrigin(existingOrigin, incomingOrigin)) continue;

      const mergedBlocks = [
        ...parsed.blocks.filter((b) => b.provenance !== newBlock.provenance),
        newBlock,
      ];
      const mergedContent = formatWakePrompt(parsed.directNote, mergedBlocks);
      const updated = tx
        .update(coordinatorInput)
        .set({ content: mergedContent })
        .where(
          and(
            eq(coordinatorInput.id, candidate.id),
            eq(coordinatorInput.state, 'pending'),
            isNull(coordinatorInput.conversationId),
          ),
        )
        .run();
      if (updated.changes > 0) {
        stepId = candidate.stepId;
        folded = true;
        break;
      }
    }

    if (!folded) {
      stepId = newRecordId();
      const directNote = directThreadMessagesSinceLastTurn(tx, threadId) ?? '';
      const content = formatWakePrompt(directNote, [newBlock]);
      tx.insert(coordinatorInput)
        .values({
          id: stepId,
          threadId,
          stepId,
          kind: 'initial',
          ownerMessageIds: [],
          content,
          conversationId: null,
          state: 'pending',
          attempt: 1,
          entryId: null,
          successorStepId: null,
          createdAt: now,
        })
        .run();
      if (incomingOrigin !== null) {
        tx.insert(imTurnOrigin)
          .values({ stepId, threadId, createdAt: now, ...incomingOrigin })
          .onConflictDoNothing()
          .run();
      }
    }

    const holdForAway = presenceStatus === 'away';
    const holdForQuiet = !holdForAway && quietRemainingMs > 0 && !needsOwnerAction;
    const holdForSiblings =
      !holdForAway &&
      !holdForQuiet &&
      !needsOwnerAction &&
      !isFailureUrgent &&
      siblingsActive &&
      (wasIdle || alreadyHeld) &&
      coalesceMs > 0;
    const willHold = holdForAway || holdForQuiet || holdForSiblings;
    const activeRun =
      threadState?.activeRun != null && existingPhase !== 'holding_updates'
        ? threadState.activeRun
        : ({ phase: willHold ? 'holding_updates' : 'chief' } satisfies ActiveRun);
    tx.update(chiefThread)
      .set({ activeRun, updatedAt: now })
      .where(eq(chiefThread.id, threadId))
      .run();
  });

  const summaryDetail =
    entry.body
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line !== '' && !line.startsWith('[') && !line.startsWith('provenance='))
      ?.slice(0, 140) ?? undefined;
  const heldItem = {
    todoId: entry.todoId,
    status: entry.status,
    receivedAt: eventNow,
    ...(todoTitle !== undefined ? { title: todoTitle } : {}),
    ...(summaryDetail !== undefined ? { detail: summaryDetail } : {}),
  };
  const wakeMachine = () => {
    deps.machineHub?.wake(threadRow.teamId);
  };
  const hubs = {
    ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
    ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
  };

  if (presenceStatus === 'away') {
    runAfterCommit(deps, 'holdWorkerWakeAway', () => {
      registerHeldWorkerWake(deps.db, {
        threadId,
        teamId: threadRow.teamId,
        userId: threadRow.userId,
        stepId,
        reason: 'away',
        item: heldItem,
        delayMs: null,
        now: eventNow,
        ...hubs,
        wakeMachine,
      });
    });
    return { stepId, folded, deferredMs: CONCURRENT_WORKERS_HOLD_CAP_MS };
  }

  if (quietRemainingMs > 0 && !needsOwnerAction) {
    runAfterCommit(deps, 'holdWorkerWakeQuiet', () => {
      registerHeldWorkerWake(deps.db, {
        threadId,
        teamId: threadRow.teamId,
        userId: threadRow.userId,
        stepId,
        reason: 'active_chat',
        item: heldItem,
        delayMs: quietRemainingMs,
        now: eventNow,
        ...hubs,
        wakeMachine,
      });
    });
    return { stepId, folded, deferredMs: quietRemainingMs };
  }

  if (
    !needsOwnerAction &&
    !isFailureUrgent &&
    siblingsActive &&
    (wasIdle || alreadyHeld) &&
    coalesceMs > 0
  ) {
    runAfterCommit(deps, 'holdWorkerWakeConcurrent', () => {
      registerHeldWorkerWake(deps.db, {
        threadId,
        teamId: threadRow.teamId,
        userId: threadRow.userId,
        stepId,
        reason: 'concurrent_workers',
        item: heldItem,
        delayMs: coalesceMs,
        now: eventNow,
        ...hubs,
        wakeMachine,
      });
    });
    if (hasActiveClaimedTurn) {
      // A turn is running: mark dirty now so drain re-runs immediately when it finishes.
      runAfterCommit(deps, 'wakeCoordinator', () => wakeCoordinator(threadId));
    }
    return { stepId, folded, deferredMs: coalesceMs };
  }

  const flushNow = () => {
    if (getThreadHoldingUpdates(deps.db, threadId, eventNow) !== null) {
      registerHeldWorkerWake(deps.db, {
        threadId,
        teamId: threadRow.teamId,
        userId: threadRow.userId,
        stepId,
        reason: 'concurrent_workers',
        item: heldItem,
        delayMs: null,
        now: eventNow,
        ...hubs,
        wakeMachine,
      });
      if (flushHeldUpdatesNow(deps, threadId, 'concurrent_batch')) return;
    }
    deps.machineHub?.wake(threadRow.teamId);
    wakeCoordinator(threadId);
  };

  runAfterCommit(deps, 'wakeCoordinator', flushNow);
  return { stepId, folded, deferredMs: 0 };
}
