import {
  type AskUserQuestionContent,
  askUserAnswersText,
  formatAskUserAnswerText,
} from '@cairn/shared';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, coordinatorInput } from '../../db/schema.js';
import { oarCardSessionIdOf } from '../../runtime/oar/oar-card-markers.js';
import { askQuestionContentOf } from './coordinator-question-store.js';

const MAX_SCAN_ROWS = 100;
const MAX_DECISIONS = 8;

function todoIdOf(content: AskUserQuestionContent): string | undefined {
  return content.todoId ?? (content.origin?.kind === 'worker' ? content.origin.todoId : undefined);
}

export function isWorkerBoundCard(content: AskUserQuestionContent): boolean {
  return (
    todoIdOf(content) !== undefined ||
    content.merge !== undefined ||
    oarCardSessionIdOf(content) !== null
  );
}

export function formatResumedAskUserPrompt(
  answered: AskUserQuestionContent | readonly AskUserQuestionContent[],
): string {
  const cards: readonly AskUserQuestionContent[] = Array.isArray(answered) ? answered : [answered];
  const lines = cards.flatMap((card) =>
    card.questions.map((question, i) => {
      const reply = card.answers?.[i];
      const text = formatAskUserAnswerText(reply, ', ').replace(/\n/g, '\n  ');
      return `- ${question.header}: ${question.question}\n  Answer: ${text}`;
    }),
  );
  return `The user has answered your earlier questions:\n${lines.join('\n')}\nContinue from here.`;
}

export function formatSettledCoordinatorDecision(content: AskUserQuestionContent): string | null {
  if (isWorkerBoundCard(content)) return null;
  if (content.status !== 'answered' || content.answers === null || content.answers.length === 0) {
    return null;
  }
  const pairs = content.questions
    .map((q, i) => {
      const text = formatAskUserAnswerText(content.answers?.[i], ', ').replace(/\s+/g, ' ').trim();
      return text === '' ? null : `${q.header}: ${q.question} -> ${text}`;
    })
    .filter((entry): entry is string => entry !== null);
  if (pairs.length === 0) return null;
  return `[owner answered Coordinator question: ${pairs.join('; ').slice(0, 800)}]`;
}

export function hotHoldAnsweredCoordinatorCardsForStep(
  db: Db,
  threadId: string,
  stepId: string,
): AskUserQuestionContent[] {
  const input = db
    .select({
      ownerMessageIds: coordinatorInput.ownerMessageIds,
      createdAt: coordinatorInput.createdAt,
    })
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.threadId, threadId),
        eq(coordinatorInput.stepId, stepId),
        eq(coordinatorInput.kind, 'initial'),
      ),
    )
    .get();
  if (input === undefined || input.ownerMessageIds.length === 0) return [];
  const rows = db
    .select({
      id: chiefMessage.id,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(
      and(eq(chiefMessage.threadId, threadId), inArray(chiefMessage.id, input.ownerMessageIds)),
    )
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const cards: AskUserQuestionContent[] = [];
  for (const id of input.ownerMessageIds) {
    const row = byId.get(id);
    if (row === undefined) continue;
    const card = askQuestionContentOf(row.content);
    if (card === null || isWorkerBoundCard(card)) continue;
    if (card.parkedAt !== undefined) continue;
    if (card.status !== 'answered' || card.answers === null || card.answers.length === 0) continue;
    const settledAt = card.answeredAt ?? row.createdAt;
    if (settledAt < input.createdAt) continue;
    cards.push(card);
  }
  return cards;
}

export function formatSettledWorkerDecision(content: AskUserQuestionContent): string | null {
  if (!isWorkerBoundCard(content)) return null;
  const todoId = todoIdOf(content);
  const targetLabel =
    todoId !== undefined ? `worker ${todoId}` : `worker (requestId=${content.requestId})`;
  const questionSummary = content.questions
    .map((q) => `${q.header}: ${q.question}`)
    .join('; ')
    .slice(0, 300);
  if (content.status === 'answered' && content.answers !== null && content.answers.length > 0) {
    const answerText = askUserAnswersText(content, content.answers).replace(/\s+/g, ' ').trim();
    if (answerText === '') return null;
    return `[owner answered ${targetLabel}: ${questionSummary} -> ${answerText.slice(0, 400)}] (read-only receipt; already delivered to Worker — do not re-ask or echo)`;
  }
  if (
    content.status === 'cancelled' &&
    content.cancelKind === 'superseded_by_message' &&
    content.supersededByMessage !== undefined &&
    content.supersededByMessage.trim() !== ''
  ) {
    const msg = content.supersededByMessage.replace(/\s+/g, ' ').trim().slice(0, 400);
    return `[owner answered ${targetLabel}: ${questionSummary} -> superseded by direct owner message: ${msg}] (read-only receipt; already delivered to Worker — do not re-ask or echo)`;
  }
  return null;
}

export function settledWorkerDecisionsBlock(
  db: Db,
  threadId: string,
  opts: { readonly sinceMs?: number; readonly todoId?: string; readonly limit?: number } = {},
): { readonly text: string; readonly latestAt: number } | null {
  const rows = db
    .select({ content: chiefMessage.content, createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'assistant')))
    .orderBy(desc(chiefMessage.createdAt))
    .limit(MAX_SCAN_ROWS)
    .all();
  const lines: string[] = [];
  let latestAt = opts.sinceMs ?? 0;
  const cap = opts.limit ?? MAX_DECISIONS;
  for (const row of rows) {
    const content = askQuestionContentOf(row.content);
    if (content === null) continue;
    if (opts.todoId !== undefined && todoIdOf(content) !== opts.todoId) continue;
    const settledAt = content.answeredAt ?? row.createdAt;
    if (opts.sinceMs !== undefined && settledAt <= opts.sinceMs) continue;
    const formatted = formatSettledWorkerDecision(content);
    if (formatted === null) continue;
    lines.push(formatted);
    if (settledAt > latestAt) latestAt = settledAt;
    if (lines.length >= cap) break;
  }
  if (lines.length === 0) return null;
  return {
    text: [
      '[Settled Worker decisions — already answered by the owner; do NOT re-ask]',
      ...lines.reverse(),
      '[End settled Worker decisions]',
    ].join('\n'),
    latestAt,
  };
}
