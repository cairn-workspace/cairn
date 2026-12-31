import type { CompactionSummary, TranscriptRow } from '@cairn/shared';
import {
  ASK_USER_QUESTION_KIND,
  askUserQuestionContentSchema,
  COMPACTION_ROW_KIND,
  codeCardOf,
  compactionRowContentSchema,
  compactionSummarySchema,
  connectorCardOf,
  NON_RUNNING_COMPACTION_PHASES,
  projectCreateCardOf,
  secretCardOf,
} from '@cairn/shared';
import { and, asc, desc, eq, gt, isNotNull, isNull, like, notInArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefMessage, chiefThread, todo } from '../../db/schema.js';
import { taskLink } from '../coordinator/helpers.js';
import { filterActiveWatches } from '../coordinator/watch-store.js';

const STATE_MAX_CHARS = 1_500;
const RUNNING_TASKS_MAX = 8;
const WATCHES_MAX = 8;
const QUESTIONS_MAX = 4;
const QUESTION_SCAN_ROWS = 200;
const EARLIER_SUMMARIES_MAX_CHARS = 8_000;

export interface CompactionEvidence {
  threadId: string;
  firstKept: string;
  entries: number;
  reason: string;
  summaryChars: number;
  boundaryAt?: number;
  summary?: CompactionSummary;
}

function pendingQuestionOf(content: unknown) {
  let parsed: unknown = null;
  if (typeof content === 'string') {
    try {
      parsed = JSON.parse(content);
    } catch {
      return null;
    }
  } else if (content !== null && typeof content === 'object') {
    parsed = content;
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    (parsed as { kind?: unknown }).kind !== ASK_USER_QUESTION_KIND
  ) {
    return null;
  }
  const question = askUserQuestionContentSchema.safeParse(parsed);
  return question.success ? question.data : null;
}

export function cardAskOf(content: unknown) {
  const card =
    secretCardOf(content) ??
    codeCardOf(content) ??
    projectCreateCardOf(content) ??
    connectorCardOf(content);
  if (card === null) return null;
  const header =
    'proposedName' in card ? card.proposedName : 'name' in card ? card.name : card.projectName;
  return { header, question: card.description ?? header, waiting: card.status === 'waiting' };
}

export function compactionStateBlock(
  db: Db,
  input: { teamId: string; threadId: string },
  maxChars = STATE_MAX_CHARS,
): string | null {
  const thread = db
    .select({ chiefId: chiefThread.chiefId, projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, input.threadId))
    .get();
  const running = db
    .select({ id: todo.id, seqNum: todo.seqNum, title: todo.title, phase: todo.phase })
    .from(todo)
    .where(
      and(
        eq(todo.teamId, input.teamId),
        thread?.projectId == null ? undefined : eq(todo.projectId, thread.projectId),
        isNull(todo.archivedAt),
        isNotNull(todo.latestBuildId),
        notInArray(todo.phase, [...NON_RUNNING_COMPACTION_PHASES]),
      ),
    )
    .orderBy(asc(todo.seqNum))
    .limit(RUNNING_TASKS_MAX)
    .all();
  const watches =
    thread === undefined
      ? []
      : filterActiveWatches(
          db,
          db
            .select({ watches: chief.watches })
            .from(chief)
            .where(eq(chief.id, thread.chiefId))
            .get()
            ?.watches.filter((watch) => watch.threadId === input.threadId) ?? [],
        ).slice(0, WATCHES_MAX);
  const questions = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, input.threadId))
    .orderBy(desc(chiefMessage.createdAt))
    .limit(QUESTION_SCAN_ROWS)
    .all()
    .flatMap((row): readonly { header: string; question: string }[] => {
      const ask = cardAskOf(row.content);
      if (ask !== null) return ask.waiting ? [ask] : [];
      const question = pendingQuestionOf(row.content);
      if (question?.status !== 'pending') return [];
      const merge = question.merge;
      if (merge !== undefined) {
        const suffix = ` (merge confirmation open, sessionId=${merge.sessionId}, commit ${merge.headSha.slice(0, 7)})`;
        return question.questions.map((item) => ({
          header: item.header,
          question: `${item.question}${suffix}`,
        }));
      }
      return question.questions;
    })
    .slice(0, QUESTIONS_MAX);
  const lines: string[] = [];
  if (running.length > 0) {
    lines.push(
      `Tasks in flight: ${running.map((task) => `${taskLink(task.id, task.title)} (${task.phase})`).join('; ')}`,
    );
  }
  if (watches.length > 0) {
    lines.push(
      `Waiting to report: ${watches.map((watch) => taskLink(watch.todoId, watch.title)).join('; ')}`,
    );
  }
  if (questions.length > 0) {
    lines.push(
      `Pending questions: ${questions
        .map((question) => `"${question.header}" ${question.question}`)
        .join('; ')}`,
    );
  }
  if (lines.length === 0) return null;
  const text = lines.join('\n');
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 1)}…`;
}

export interface CompactionMarkerDeps {
  db: Db;
  hub?: { publishMessage(threadId: string, row: TranscriptRow): void } | undefined;
}

export function compactionMarkerId(threadId: string, firstKept: string): string {
  return `compaction-${threadId}-${firstKept}`;
}

export function recordCompactionMarker(
  deps: CompactionMarkerDeps,
  evidence: CompactionEvidence,
): string | null {
  if (evidence.entries <= 0) return null;
  const thread = deps.db
    .select({ projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, evidence.threadId))
    .get();
  if (thread === undefined) return null;
  const id = compactionMarkerId(evidence.threadId, evidence.firstKept);
  const payload = {
    kind: COMPACTION_ROW_KIND,
    firstKept: evidence.firstKept,
    entries: evidence.entries,
    boundaryAt: evidence.boundaryAt ?? null,
    ...(evidence.reason ? { reason: evidence.reason } : {}),
    ...(evidence.summary !== undefined ? { summary: evidence.summary } : {}),
  };
  const row: TranscriptRow = {
    id,
    role: 'system',
    content: JSON.stringify(payload),
    projectId: thread.projectId,
    createdAt: Date.now(),
  };
  const existing = deps.db
    .select({ id: chiefMessage.id })
    .from(chiefMessage)
    .where(eq(chiefMessage.id, id))
    .get();
  if (existing !== undefined) return id;
  deps.db
    .insert(chiefMessage)
    .values({ ...row, threadId: evidence.threadId })
    .onConflictDoNothing()
    .run();
  deps.hub?.publishMessage(evidence.threadId, {
    ...row,
    content: JSON.stringify(
      evidence.reason === 'model_change'
        ? { kind: COMPACTION_ROW_KIND, reason: 'model_change' }
        : { kind: COMPACTION_ROW_KIND },
    ),
  });
  return id;
}

export function compactionMarkerOf(content: unknown): {
  firstKept: string;
  entries: number;
  boundaryAt: number | null;
  reason?: string;
  summary?: CompactionSummary;
} | null {
  let parsed: unknown = content;
  if (typeof content === 'string') {
    try {
      parsed = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const row = compactionRowContentSchema.safeParse(parsed);
  if (row.success) {
    return {
      firstKept: row.data.firstKept,
      entries: row.data.entries,
      boundaryAt: row.data.boundaryAt,
      ...(row.data.reason !== undefined ? { reason: row.data.reason } : {}),
      ...(row.data.summary !== undefined ? { summary: row.data.summary } : {}),
    };
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.kind !== COMPACTION_ROW_KIND) return null;
  const firstKept = typeof obj.firstKept === 'string' ? obj.firstKept.slice(0, 200) : '';
  const entries =
    typeof obj.entries === 'number' && Number.isFinite(obj.entries)
      ? Math.max(0, Math.trunc(obj.entries))
      : 0;
  const boundaryAt =
    typeof obj.boundaryAt === 'number' && Number.isFinite(obj.boundaryAt)
      ? Math.trunc(obj.boundaryAt)
      : null;
  const rawReason = typeof obj.reason === 'string' ? obj.reason.trim().slice(0, 64) : '';
  const parsedSummary =
    obj.summary !== undefined ? compactionSummarySchema.safeParse(obj.summary) : null;
  return {
    firstKept,
    entries,
    boundaryAt,
    ...(rawReason !== '' ? { reason: rawReason } : {}),
    ...(parsedSummary?.success ? { summary: parsedSummary.data } : {}),
  };
}

export function saveCompactionSummary(
  db: Db,
  threadId: string,
  markerId: string,
  summary: CompactionSummary,
): boolean {
  const existing = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.id, markerId)))
    .get();
  if (existing === undefined) return false;
  const parsed = compactionMarkerOf(existing.content);
  if (parsed === null) return false;
  const next = JSON.stringify({
    kind: COMPACTION_ROW_KIND,
    firstKept: parsed.firstKept,
    entries: parsed.entries,
    boundaryAt: parsed.boundaryAt,
    ...(parsed.reason !== undefined ? { reason: parsed.reason } : {}),
    summary,
  });
  db.update(chiefMessage)
    .set({ content: next })
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.id, markerId)))
    .run();
  return true;
}

function earlierSummaryText(summary: CompactionSummary): string {
  const list = (title: string, items: readonly string[]): string[] =>
    items.length === 0 ? [] : [`${title}:`, ...items.map((item) => `- ${item}`)];
  return [
    ...(summary.lead === '' ? [] : [summary.lead]),
    ...list('Decisions', summary.decisions),
    ...list('Still open', summary.pending),
    ...list(
      'Tasks',
      summary.tasks.map((task) => {
        const name =
          typeof task.todoId === 'string' ? taskLink(task.todoId, task.title) : task.title;
        return task.note === undefined ? name : `${name}: ${task.note}`;
      }),
    ),
    ...list(
      'What happened',
      summary.narrative.map((item) =>
        item.label === undefined ? item.text : `${item.label}: ${item.text}`,
      ),
    ),
    ...list('Files and findings', summary.clues),
  ].join('\n');
}

export function summarizedUntil(db: Db, threadId: string): number | null {
  const rows = db
    .select({ content: chiefMessage.content, createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'system'),
        like(chiefMessage.id, `${compactionMarkerId(threadId, '')}%`),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .all();
  for (const row of rows) {
    const marker = compactionMarkerOf(row.content);
    if (marker?.summary?.source === 'model') return marker.boundaryAt ?? row.createdAt;
  }
  return null;
}

export function earlierSummariesBlock(
  db: Db,
  threadId: string,
  since: number | null = null,
): string | null {
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'system'),
        like(chiefMessage.id, `${compactionMarkerId(threadId, '')}%`),
        since === null ? undefined : gt(chiefMessage.createdAt, since),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .all();
  const newestFirst: string[] = [];
  let room = EARLIER_SUMMARIES_MAX_CHARS;
  for (const row of rows) {
    const summary = compactionMarkerOf(row.content)?.summary;
    if (summary === undefined) continue;
    const text = earlierSummaryText(summary);
    if (text === '') continue;
    if (text.length > room) {
      if (newestFirst.length === 0) newestFirst.push(`${text.slice(0, room - 1)}…`);
      break;
    }
    newestFirst.push(text);
    room -= text.length;
  }
  return newestFirst.length === 0 ? null : newestFirst.reverse().join('\n\n');
}
