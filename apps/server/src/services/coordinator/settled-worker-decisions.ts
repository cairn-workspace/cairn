import { type AskUserQuestionContent, askUserAnswersText } from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage } from '../../db/schema.js';
import { oarCardSessionIdOf } from '../../runtime/oar/oar-card-markers.js';
import { askQuestionContentOf } from './coordinator-question-store.js';

const MAX_SCAN_ROWS = 100;
const MAX_DECISIONS = 8;

function isWorkerBoundCard(content: AskUserQuestionContent): boolean {
  return (
    content.todoId !== undefined ||
    content.merge !== undefined ||
    oarCardSessionIdOf(content) !== null
  );
}

export function formatSettledWorkerDecision(content: AskUserQuestionContent): string | null {
  if (!isWorkerBoundCard(content)) return null;
  const todoPart = content.todoId !== undefined ? `todoId=${content.todoId}, ` : '';
  const questionSummary = content.questions
    .map((q) => `${q.header}: ${q.question}`)
    .join('; ')
    .slice(0, 300);
  if (content.status === 'answered' && content.answers !== null && content.answers.length > 0) {
    const answerText = askUserAnswersText(content, content.answers).replace(/\s+/g, ' ').trim();
    if (answerText === '') return null;
    return `[Settled Worker decision (${todoPart}requestId=${content.requestId})] ${questionSummary} -> Owner answered: ${answerText.slice(0, 400)} (already delivered to Worker; do not re-ask)`;
  }
  if (
    content.status === 'cancelled' &&
    content.cancelKind === 'superseded_by_message' &&
    content.supersededByMessage !== undefined &&
    content.supersededByMessage.trim() !== ''
  ) {
    const msg = content.supersededByMessage.replace(/\s+/g, ' ').trim().slice(0, 400);
    return `[Settled Worker decision (${todoPart}requestId=${content.requestId})] ${questionSummary} -> Superseded by direct owner message: ${msg}`;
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
    if (opts.todoId !== undefined && content.todoId !== opts.todoId) continue;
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
