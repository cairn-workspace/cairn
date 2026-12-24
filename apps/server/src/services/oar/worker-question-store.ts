import {
  ASK_USER_QUESTION_KIND,
  type AskUserCancelKind,
  type AskUserQuestionContent,
  askUserQuestionContentSchema,
  resolveAskUserCancelKind,
  type TaskDecision,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, message } from '../../db/schema.js';
import { KeyedWakeup } from '../../lib/wait-signal.js';
import {
  askQuestionContentOf,
  publishQuestion as publishCard,
  writeQuestion as writeCard,
} from '../coordinator/coordinator-question-store.js';
import type { ConversationStreamHub } from '../system/events.js';

export const FORWARD_CARD_PREFIX = 'forward-';
export const FORWARD_CONTEXT_PREFIX = 'forward-context-';

export function forwardCardId(requestId: string): string {
  return `${FORWARD_CARD_PREFIX}${requestId}`;
}

export interface QuestionAnswer {
  question: AskUserQuestionContent;
  answer: string;
  by: TaskDecision['by'];
}

export interface StoreDeps {
  db: Db;
  convHub?: ConversationStreamHub;
}

function contentOf(raw: unknown): AskUserQuestionContent | null {
  if (raw === null || typeof raw !== 'object') return null;
  if ((raw as { kind?: unknown }).kind !== ASK_USER_QUESTION_KIND) return null;
  const parsed = askUserQuestionContentSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function readWorkerQuestion(
  db: Db,
  buildId: string,
  requestId: string,
): AskUserQuestionContent | null {
  const row = db
    .select()
    .from(message)
    .where(and(eq(message.id, requestId), eq(message.conversationId, buildId)))
    .get();
  return row === undefined ? null : contentOf(row.content);
}

function publishQuestion(
  deps: StoreDeps,
  buildId: string,
  requestId: string,
  content: AskUserQuestionContent,
  createdAt: number,
): void {
  deps.convHub?.publishMessage(buildId, {
    id: requestId,
    role: 'assistant',
    content,
    createdAt,
    actor: null,
  });
}

export const workerQuestionWakeups = new KeyedWakeup();

export function writeWorkerQuestion(
  deps: StoreDeps,
  buildId: string,
  requestId: string,
  content: AskUserQuestionContent,
  createdAt: number,
): boolean {
  const inserted = deps.db
    .insert(message)
    .values({
      id: requestId,
      conversationId: buildId,
      role: 'assistant',
      content,
      createdAt,
      actor: null,
    })
    .onConflictDoNothing()
    .run();
  if (inserted.changes === 0) return false;
  publishQuestion(deps, buildId, requestId, content, createdAt);
  return true;
}

export function updateWorkerQuestion(
  deps: StoreDeps,
  buildId: string,
  requestId: string,
  content: AskUserQuestionContent,
  createdAt: number,
): void {
  if (readWorkerQuestion(deps.db, buildId, requestId) === null) return;
  deps.db
    .update(message)
    .set({ content })
    .where(and(eq(message.id, requestId), eq(message.conversationId, buildId)))
    .run();
  publishQuestion(deps, buildId, requestId, content, createdAt);
  settleForwardedCard(deps, requestId, content);
  workerQuestionWakeups.notify(requestId);
}

function settleForwardedCard(
  deps: StoreDeps,
  requestId: string,
  worker: AskUserQuestionContent,
): void {
  if (worker.status === 'pending') return;
  const cardId = forwardCardId(requestId);
  const row = deps.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
  const card = row === undefined ? null : askQuestionContentOf(row.content);
  if (row === undefined || card === null || card.status !== 'pending') return;
  const { cancelReason: _drop, cancelKind: _dropKind, ...rest } = card;
  writeCard(
    deps.db,
    row.threadId,
    cardId,
    {
      ...rest,
      status: worker.status,
      answers: worker.answers,
      ...(worker.cancelKind !== undefined ? { cancelKind: worker.cancelKind } : {}),
      ...(worker.cancelReason !== undefined ? { cancelReason: worker.cancelReason } : {}),
      ...(worker.answeredAt !== undefined ? { answeredAt: worker.answeredAt } : {}),
      ...(worker.answeredBy !== undefined ? { answeredBy: worker.answeredBy } : {}),
    },
    row.createdAt,
  );
  publishCard(deps, row.threadId, cardId);
}

export interface WorkerQuestionRow {
  id: string;
  createdAt: number;
  content: AskUserQuestionContent;
}

export function workerQuestionRows(db: Db, buildId: string): WorkerQuestionRow[] {
  return db
    .select()
    .from(message)
    .where(eq(message.conversationId, buildId))
    .all()
    .flatMap((row) => {
      const content = contentOf(row.content);
      return content !== null ? [{ id: row.id, createdAt: row.createdAt, content }] : [];
    });
}

function pendingRows(db: Db, buildId: string): WorkerQuestionRow[] {
  return workerQuestionRows(db, buildId).filter((row) => row.content.status === 'pending');
}

export function pendingWorkerQuestionIds(db: Db, buildId: string): string[] {
  return pendingRows(db, buildId).map((row) => row.id);
}

export function pendingWorkerQuestions(db: Db, buildId: string): AskUserQuestionContent[] {
  return pendingRows(db, buildId).map((row) => row.content);
}

export function cancelPendingWorkerQuestions(
  deps: StoreDeps,
  buildId: string,
  reason: string,
  cancelKind?: AskUserCancelKind,
): void {
  const resolvedCancelKind = cancelKind ?? resolveAskUserCancelKind({ cancelReason: reason });
  for (const row of pendingRows(deps.db, buildId)) {
    updateWorkerQuestion(
      deps,
      buildId,
      row.id,
      { ...row.content, status: 'cancelled', cancelKind: resolvedCancelKind, cancelReason: reason },
      row.createdAt,
    );
  }
}
