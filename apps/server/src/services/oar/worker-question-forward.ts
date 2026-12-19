import { ASK_USER_QUESTION_KIND, type AskUserQuestionContent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { chiefMessage, chiefThread, type todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { announceQuestion, type ChiefQuestionDeps } from '../coordinator/coordinator-questions.js';
import type { ChiefDeps } from '../coordinator/coordinator-store.js';
import { resolveOarTargetThread } from './oar-control-plane-hooks.js';
import {
  FORWARD_CONTEXT_PREFIX,
  forwardCardId,
  workerQuestionRows,
} from './worker-question-store.js';

type TodoRow = typeof todo.$inferSelect;

export function forwardWorkerQuestions(deps: ChiefDeps & ChiefQuestionDeps, row: TodoRow): void {
  if (row.latestBuildId === null) return;
  const buildId = row.latestBuildId;
  const pending = workerQuestionRows(deps.db, buildId).filter(
    (question) => question.content.status === 'pending',
  );
  if (pending.length === 0) return;
  const targetThread = resolveOarTargetThread(deps, { teamId: row.teamId, sessionId: buildId });
  const threadId = targetThread.id;
  for (const question of pending) {
    const cardId = forwardCardId(question.id);
    const existing = deps.db
      .select({ threadId: chiefMessage.threadId, archivedAt: chiefThread.archivedAt })
      .from(chiefMessage)
      .leftJoin(chiefThread, eq(chiefMessage.threadId, chiefThread.id))
      .where(eq(chiefMessage.id, cardId))
      .get();
    if (existing !== undefined) {
      if (existing.threadId !== threadId && existing.archivedAt !== null) {
        deps.db
          .update(chiefMessage)
          .set({ threadId, projectId: targetThread.projectId ?? null })
          .where(eq(chiefMessage.id, cardId))
          .run();
        announceQuestion(deps, threadId, cardId);
      }
      continue;
    }
    const now = nowMs();
    const attachments = attachmentsBefore(deps, buildId, question.createdAt);
    const contextId = `${FORWARD_CONTEXT_PREFIX}${question.id}`;
    const card: AskUserQuestionContent = {
      kind: ASK_USER_QUESTION_KIND,
      requestId: cardId,
      status: 'pending',
      questions: question.content.questions,
      answers: null,
      forwardedFrom: { todoId: row.id, buildId, requestId: question.id },
    };
    deps.db.transaction(() => {
      if (attachments !== null) {
        deps.db
          .insert(chiefMessage)
          .values({
            id: contextId,
            threadId,
            role: 'assistant',
            content: attachments,
            projectId: row.projectId,
            createdAt: now,
          })
          .onConflictDoNothing()
          .run();
      }
      deps.db
        .insert(chiefMessage)
        .values({
          id: cardId,
          threadId,
          role: 'assistant',
          content: JSON.stringify(card),
          projectId: row.projectId,
          createdAt: now + 1,
        })
        .onConflictDoNothing()
        .run();
    });
    if (attachments !== null) {
      deps.convHub?.publishMessage(threadId, {
        id: contextId,
        role: 'assistant',
        content: attachments,
        projectId: row.projectId,
        createdAt: now,
      });
    }
    announceQuestion(deps, threadId, cardId);
  }
}

function attachmentsBefore(deps: ChiefDeps, buildId: string, askedAt: number): string | null {
  // The legacy `step` table is retired, so the asking turn's id (used to locate
  // its attachment output row) can no longer be resolved.
  void deps;
  void buildId;
  void askedAt;
  return null;
}
