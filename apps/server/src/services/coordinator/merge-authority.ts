import { isChiefConversationId } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { chiefMessage, todo } from '../../db/schema.js';
import type { Db } from '../../db/types.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId } from '../../lib/ids.js';
import { oarQuestionAnswerText } from '../oar/oar-control-plane-hooks.js';
import type { OarWorkerDispatchDeps } from '../oar/oar-worker-dispatch.js';
import { mergeCardOf } from '../tasks/merge-confirm.js';
import { ASK_PARKED_REASON } from './coordinator-question-store.js';
import { ASK_PARK_MS, createOrGetQuestion, holdForQuestion } from './coordinator-questions.js';
import {
  type CoordinatorMcpDeps,
  resolveCoordinatorUser,
} from './oar-coordinator-mcp-validation.js';

function isOwnerChiefMessage(db: Db, threadId: string, messageId: string): boolean {
  const row = db
    .select({
      role: chiefMessage.role,
      origin: chiefMessage.origin,
      sentByAgent: chiefMessage.sentByAgent,
    })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, messageId), eq(chiefMessage.threadId, threadId)))
    .get();
  return (
    row !== undefined &&
    row.role === 'user' &&
    row.sentByAgent !== true &&
    (row.origin === null || row.origin === 'user')
  );
}

function recordedMergeRequestForSession(
  deps: CoordinatorMcpDeps,
  sessionId: string,
): string | null {
  const fromMeta = deps.store.readSessionMetadata(sessionId)?.mergeRequestMessageId;
  if (typeof fromMeta === 'string' && fromMeta.length > 0) return fromMeta;
  const linked = deps.db
    .select({ request: todo.request })
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, deps.teamId)))
    .get();
  const fromTodo = linked?.request?.mergeRequestMessageId;
  return typeof fromTodo === 'string' && fromTodo.length > 0 ? fromTodo : null;
}

export function validateCurrentTurnMergeRequest(
  deps: CoordinatorMcpDeps,
  messageId: string,
): string {
  const threadId = deps.threadId;
  if (!threadId || !isChiefConversationId(threadId)) {
    throw new HttpError(400, 'mergeRequestMessageId requires a Coordinator thread');
  }
  const turnIds = deps.turnOwnerMessageIds?.() ?? [];
  if (!turnIds.includes(messageId) || !isOwnerChiefMessage(deps.db, threadId, messageId)) {
    throw new HttpError(400, 'mergeRequestMessageId must be an owner message in the current turn');
  }
  return messageId;
}

export function recordTaskMergeRequest(
  deps: CoordinatorMcpDeps,
  target: { sessionId?: string; todoId?: string },
  messageId: string,
): void {
  if (target.sessionId !== undefined) {
    const existing = deps.store.readSessionMetadata(target.sessionId) ?? {};
    deps.store.writeSessionMetadata(target.sessionId, {
      ...existing,
      mergeRequestMessageId: messageId,
    });
  }
  const linked =
    target.todoId !== undefined
      ? deps.db
          .select({ id: todo.id, request: todo.request })
          .from(todo)
          .where(and(eq(todo.id, target.todoId), eq(todo.teamId, deps.teamId)))
          .get()
      : target.sessionId !== undefined
        ? deps.db
            .select({ id: todo.id, request: todo.request })
            .from(todo)
            .where(and(eq(todo.latestBuildId, target.sessionId), eq(todo.teamId, deps.teamId)))
            .get()
        : undefined;
  if (linked?.request != null) {
    deps.db
      .update(todo)
      .set({ request: { ...linked.request, mergeRequestMessageId: messageId } })
      .where(eq(todo.id, linked.id))
      .run();
  }
}

export function resolveAuthorizedMergeOwnerMessage(
  deps: CoordinatorMcpDeps,
  sessionId: string,
  requestedId: string | undefined,
): string | null {
  const threadId = deps.threadId;
  if (!threadId || !isChiefConversationId(threadId) || requestedId === undefined) return null;
  if (!isOwnerChiefMessage(deps.db, threadId, requestedId)) return null;
  if ((deps.turnOwnerMessageIds?.() ?? []).includes(requestedId)) return requestedId;
  return recordedMergeRequestForSession(deps, sessionId) === requestedId ? requestedId : null;
}

export async function requestMergeConfirmationCard(
  deps: CoordinatorMcpDeps,
  dispatchDeps: OarWorkerDispatchDeps,
  sessionId: string,
): Promise<Record<string, unknown>> {
  const threadId = deps.threadId;
  if (!threadId || !isChiefConversationId(threadId)) {
    throw new HttpError(400, 'ship_task requires a Coordinator thread');
  }
  const locale = resolveCoordinatorUser(deps).locale ?? 'zh';
  const question = locale.startsWith('en') ? 'Confirm merging this task?' : '确认合并此任务？';
  const card = mergeCardOf(dispatchDeps, { sessionId, question, locale });
  const requestId = `ask-merge-${newRecordId()}`;
  const ownerIds = [...(deps.turnOwnerMessageIds?.() ?? [])];
  const turnId = deps.turnId?.() ?? null;
  const askedFor = ownerIds.length > 0 ? ownerIds : turnId !== null ? [turnId] : [];
  const rawProjectId = deps.turnProjectId?.();
  const projectId = rawProjectId !== undefined ? rawProjectId : (deps.projectId ?? null);
  const qDeps = {
    db: deps.db,
    ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
    ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
    ...(deps.user !== undefined ? { user: deps.user } : {}),
    ...(deps.vapidKeys !== undefined ? { vapidKeys: deps.vapidKeys } : {}),
  };
  createOrGetQuestion(qDeps, { threadId, requestId, ...card, askedFor, projectId });
  const parkMs = deps.askUserParkMs ?? ASK_PARK_MS;
  const signal = deps.turnAbortSignal?.();
  const held = await holdForQuestion(qDeps, {
    threadId,
    requestId,
    holdMs: parkMs + 1_000,
    parkMs,
    ...(signal !== undefined ? { signal } : {}),
  });
  if (signal?.aborted) {
    return {
      confirmationRequired: true,
      requestId,
      cancelled: true,
      reason: typeof signal.reason === 'string' ? signal.reason : 'Turn aborted',
    };
  }
  if (held === null) {
    return {
      confirmationRequired: true,
      requestId,
      cancelled: true,
      reason: 'Question hold timed out',
    };
  }
  if (held.status === 'cancelled') {
    const parked = held.cancelReason === ASK_PARKED_REASON;
    return {
      confirmationRequired: true,
      requestId,
      ...(parked ? { parked: true } : { cancelled: true }),
      ...(held.cancelReason !== undefined ? { reason: held.cancelReason } : {}),
    };
  }
  return {
    confirmationRequired: true,
    requestId,
    status: 'answered',
    answer: oarQuestionAnswerText(held),
    answers: held.answers ?? [],
    ...(held.merge?.shipId !== undefined
      ? {
          merge: 'started',
          shipId: held.merge.shipId,
          note: 'The owner confirmed and Cairn has already started this merge. End your turn; you are woken when it finishes.',
        }
      : {}),
  };
}
