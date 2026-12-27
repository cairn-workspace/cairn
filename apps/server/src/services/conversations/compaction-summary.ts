import {
  ASK_USER_QUESTION_KIND,
  askUserQuestionContentSchema,
  type CompactionSummary,
  type CompactionSummaryLiveTask,
  type CompactionSummaryNarrativeItem,
  type CompactionSummaryResponse,
  type CompactionSummaryTaskRef,
  compactionSummaryResponseSchema,
  compactionSummarySchema,
  type Phase,
  redactSecrets,
  type SecretBox,
  thinkingLevelSchema,
} from '@cairn/shared';
import { and, asc, eq, inArray, lt, max, sql } from 'drizzle-orm';
import type { Logger } from 'pino';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { databaseIdentity } from '../../db/identity.js';
import { chiefMessage, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import {
  type HistoryScope,
  previousMarkerAt,
  requireOwnThread,
} from '../coordinator/coordinator-history.js';
import { coordinatorProviders } from '../coordinator/credentials.js';
import { providerBinding } from '../coordinator/provider-binding.js';
import { createLightweightModels, summarizerFor } from '../providers/lightweight-model.js';
import { clipSummaryText, selectDeterministicSummaryLines } from './compaction-constraints.js';
import { cardAskOf, compactionMarkerOf, saveCompactionSummary } from './compaction-state.js';

export type CompactionSummarize = (prompt: string) => Promise<string | null>;

export interface CompactionSummaryDeps {
  db: Db;
  box?: SecretBox | undefined;
  logger?: Pick<Logger, 'warn'> | undefined;
  summarize?: CompactionSummarize | undefined;
}

interface DiscoveredTask {
  todoId: string;
  title: string;
}

interface SegmentFacts {
  transcriptLines: string[];
  userLines: string[];
  assistantLines: string[];
  tasks: DiscoveredTask[];
  pending: string[];
  clues: string[];
  memoryCount: number;
  startAt: number | null;
  endAt: number | null;
  messageCount: number;
}

const SEGMENT_MAX_CHARS = 120_000;
const SUMMARIZE_TIMEOUT_MS = 25_000;
const TASK_LINK_RE = /\[([^\]\n]{1,200})\]\(todo:([A-Za-z0-9_-]+)\)/g;
const PATH_CLUE_RE = /\b(?:apps|packages|scripts|docs)\/[A-Za-z0-9_./-]{2,80}(?:\.[A-Za-z0-9]+)?/g;
const TOOLCALL_LINE_RE = /^\[toolcall:[^\n]*\]$/gm;
const NOOP_RE = /<noop\s*\/>/gi;

const inFlightByDb = new WeakMap<Db, Map<string, Promise<CompactionSummaryResponse>>>();

function inFlightFor(db: Db): Map<string, Promise<CompactionSummaryResponse>> {
  const key = databaseIdentity(db);
  const existing = inFlightByDb.get(key);
  if (existing !== undefined) return existing;
  const created = new Map<string, Promise<CompactionSummaryResponse>>();
  inFlightByDb.set(key, created);
  return created;
}

const modelSummaryPayloadSchema = z.object({
  lead: z.string().max(1000).default(''),
  decisions: z.array(z.string().min(1).max(1000)).max(30).default([]),
  tasks: z
    .array(
      z.object({
        todoId: z.string().nullable().optional(),
        title: z.string().min(1).max(300),
        note: z.string().max(500).optional(),
      }),
    )
    .max(30)
    .default([]),
  pending: z.array(z.string().min(1).max(1000)).max(20).default([]),
  narrative: z
    .array(
      z.object({
        label: z.string().max(80).optional(),
        text: z.string().min(1).max(1000),
      }),
    )
    .max(30)
    .default([]),
  clues: z.array(z.string().min(1).max(500)).max(30).default([]),
});

function parseJsonValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return raw;
  try {
    return JSON.parse(trimmed);
  } catch {
    return raw;
  }
}

function sanitizeReadableLine(text: string): string {
  const redacted = String(redactSecrets(text).value ?? '');
  return redacted
    .replace(TOOLCALL_LINE_RE, '')
    .replace(NOOP_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const clipText = clipSummaryText;

function recordTaskCandidate(map: Map<string, string>, todoId: unknown, title: unknown): void {
  if (typeof todoId !== 'string' || todoId.trim() === '') return;
  const cleanId = todoId.trim();
  const cleanTitle = typeof title === 'string' && title.trim() !== '' ? title.trim() : '';
  if (!map.has(cleanId) || (map.get(cleanId) === '' && cleanTitle !== '')) {
    map.set(cleanId, cleanTitle);
  }
}

function extractTaskFromResult(result: unknown, args: unknown, tasks: Map<string, string>): void {
  const argTitle =
    args !== null && typeof args === 'object' && 'title' in args
      ? (args as { title?: unknown }).title
      : undefined;
  const argTodoId =
    args !== null && typeof args === 'object' && 'todoId' in args
      ? (args as { todoId?: unknown }).todoId
      : undefined;
  const parsed = parseJsonValue(result);
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item !== null && typeof item === 'object' && 'text' in item) {
        extractTaskFromResult((item as { text?: unknown }).text, args, tasks);
      } else {
        extractTaskFromResult(item, args, tasks);
      }
    }
    return;
  }
  if (parsed !== null && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    const id = obj.todoId ?? obj.id ?? argTodoId;
    const title = obj.title ?? argTitle;
    recordTaskCandidate(tasks, id, title);
    return;
  }
  if (typeof parsed === 'string') {
    for (const match of parsed.matchAll(TASK_LINK_RE)) {
      recordTaskCandidate(tasks, match[2], match[1]);
    }
  }
}

function extractTextBlocksFromContent(parsed: unknown): string {
  if (typeof parsed === 'string') return parsed;
  if (Array.isArray(parsed)) {
    return parsed
      .map((item) => extractTextBlocksFromContent(item))
      .filter((part) => part !== '')
      .join('\n');
  }
  if (parsed === null || typeof parsed !== 'object') return '';
  const record = parsed as Record<string, unknown>;
  if (record.type === 'text' && typeof record.text === 'string') return record.text;
  return '';
}

function newestLines(lines: readonly string[], maxChars: number): string[] {
  let room = maxChars;
  let from = lines.length;
  while (from > 0) {
    room -= (lines[from - 1] ?? '').length;
    if (room < 0) break;
    from -= 1;
  }
  return lines.slice(from);
}

function collectSegmentFacts(
  db: Db,
  teamId: string,
  rows: readonly { id: string; role: string; content: unknown; createdAt: number }[],
): SegmentFacts {
  const transcriptLines: string[] = [];
  const userLines: string[] = [];
  const assistantLines: string[] = [];
  const taskMap = new Map<string, string>();
  const pending: string[] = [];
  const pendingSeen = new Set<string>();
  const pathSet = new Set<string>();
  let memoryCount = 0;
  let startAt: number | null = null;
  let endAt: number | null = null;
  let messageCount = 0;

  for (const row of rows) {
    if (row.role === 'system') continue;
    const parsed = parseJsonValue(row.content);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      if (obj.kind === 'modelCall') continue;
      if (obj.kind === ASK_USER_QUESTION_KIND) {
        const question = askUserQuestionContentSchema.safeParse(obj);
        if (question.success && question.data.status === 'pending') {
          for (const item of question.data.questions) {
            const label =
              item.header.trim() === ''
                ? item.question.trim()
                : `${item.header.trim()}：${item.question.trim()}`;
            if (label !== '' && !pendingSeen.has(label)) {
              pendingSeen.add(label);
              pending.push(label);
            }
          }
        }
        continue;
      }
      const ask = cardAskOf(obj);
      if (ask !== null) {
        if (ask.waiting) pending.push(`${ask.header}：${ask.question}`);
        continue;
      }
      if (obj.kind === 'toolcall' && obj.call !== null && typeof obj.call === 'object') {
        const call = obj.call as Record<string, unknown>;
        const name = typeof call.name === 'string' ? call.name : '';
        if (name === 'dispatch_task' || name === 'create_todo' || name === 'update_todo') {
          extractTaskFromResult(call.result, call.arguments, taskMap);
        } else if (name === 'memory_write' && call.isError !== true) {
          memoryCount += 1;
        }
        continue;
      }
    }

    const rawText = extractTextBlocksFromContent(parsed);
    const sanitized = sanitizeReadableLine(rawText);
    if (sanitized === '') continue;

    for (const match of sanitized.matchAll(TASK_LINK_RE)) {
      recordTaskCandidate(taskMap, match[2], match[1]);
    }
    for (const match of sanitized.matchAll(PATH_CLUE_RE)) {
      if (pathSet.size < 6) pathSet.add(match[0]);
    }

    const plainText = sanitized.replace(TASK_LINK_RE, (_all, label: string) => `「${label}」`);
    if (plainText.trim() === '') continue;

    messageCount += 1;
    if (startAt === null || row.createdAt < startAt) startAt = row.createdAt;
    if (endAt === null || row.createdAt > endAt) endAt = row.createdAt;

    if (row.role === 'user') {
      userLines.push(clipText(plainText, 400));
    } else if (row.role === 'assistant') {
      assistantLines.push(clipText(plainText, 400));
    }

    const line = `${row.role === 'user' ? 'User' : 'Coordinator'}: ${clipText(plainText, 1200)}`;
    transcriptLines.push(line);
  }

  const candidateIds = [...taskMap.keys()];
  const liveRows =
    candidateIds.length === 0
      ? []
      : db
          .select({ id: todo.id, title: todo.title })
          .from(todo)
          .where(and(eq(todo.teamId, teamId), inArray(todo.id, candidateIds)))
          .all();
  const liveTitleMap = new Map(liveRows.map((entry) => [entry.id, entry.title]));

  const tasks: DiscoveredTask[] = [];
  for (const [todoId, fallbackTitle] of taskMap) {
    const title = liveTitleMap.get(todoId) ?? fallbackTitle;
    if (title !== '') tasks.push({ todoId, title });
  }

  return {
    transcriptLines: newestLines(transcriptLines, SEGMENT_MAX_CHARS),
    userLines,
    assistantLines,
    tasks,
    pending,
    clues: [...pathSet].map((path) => `相关位置：\`${path}\``),
    memoryCount,
    startAt,
    endAt,
    messageCount,
  };
}

function buildSummaryPrompt(facts: SegmentFacts): string {
  const taskList =
    facts.tasks.length === 0
      ? '(none)'
      : facts.tasks.map((task) => `- todoId=${task.todoId} | title=${task.title}`).join('\n');
  const pendingList =
    facts.pending.length === 0 ? '(none)' : facts.pending.map((item) => `- ${item}`).join('\n');
  return [
    'Summarise the conversation below for the user to read. Answer with one JSON object: no code fence, no text before or after it.',
    '',
    'Shape:',
    '{"lead":"1-2 sentences: what this part of the conversation was about and for","decisions":["one settled point per item, one sentence each"],"tasks":[{"todoId":"the todoId from the list below if it matches, otherwise null","title":"readable task title","note":"one sentence on where it stands"}],"pending":["what still needs the user"],"narrative":[{"label":"topic","text":"1-2 sentences on how it went"}],"clues":["key module paths or technical findings; file paths may be in backticks"]}',
    '',
    '- Write every text value in the language the user writes in below, in plain, short sentences.',
    '- Use only what the conversation says.',
    '- Name tasks by their titles. Tool names, JSON arguments, sessionId, workerSessionId and `#123` task numbers mean nothing to the user.',
    '- Use [] for an empty list. Settled points and what still needs the user matter most.',
    '',
    'Tasks found in the conversation:',
    taskList,
    '',
    'Questions waiting for the user:',
    pendingList,
    '',
    'Conversation:',
    facts.transcriptLines.join('\n'),
  ].join('\n');
}

function cleanTextField(text: string): string {
  return String(redactSecrets(text).value ?? '')
    .replace(TOOLCALL_LINE_RE, '')
    .replace(TASK_LINK_RE, (_all, label: string) => `「${label}」`)
    .trim();
}

function parseModelSummary(raw: string, facts: SegmentFacts): CompactionSummary | null {
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end < start) return null;
  const body = raw.slice(start, end + 1);
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(body);
  } catch {
    return null;
  }
  const parsed = modelSummaryPayloadSchema.safeParse(parsedJson);
  if (!parsed.success) return null;

  const taskIdByTitle = new Map<string, string>();
  for (const task of facts.tasks) {
    taskIdByTitle.set(task.title.toLowerCase(), task.todoId);
  }
  const knownIds = new Set(facts.tasks.map((task) => task.todoId));

  const tasks: CompactionSummaryTaskRef[] = [];
  const seenTaskKeys = new Set<string>();
  for (const item of parsed.data.tasks) {
    const cleanTitle = cleanTextField(item.title);
    if (cleanTitle === '') continue;
    const matchedId =
      typeof item.todoId === 'string' && knownIds.has(item.todoId)
        ? item.todoId
        : (taskIdByTitle.get(cleanTitle.toLowerCase()) ?? null);
    const key = matchedId ?? cleanTitle;
    if (seenTaskKeys.has(key)) continue;
    seenTaskKeys.add(key);
    const cleanNote = item.note === undefined ? undefined : cleanTextField(item.note);
    tasks.push({
      todoId: matchedId,
      title: cleanTitle,
      ...(cleanNote !== undefined && cleanNote !== '' ? { note: cleanNote } : {}),
    });
  }
  for (const known of facts.tasks) {
    if (!seenTaskKeys.has(known.todoId)) {
      seenTaskKeys.add(known.todoId);
      tasks.push({ todoId: known.todoId, title: known.title });
    }
  }

  const pendingSet = new Set<string>();
  const pending: string[] = [];
  for (const item of [...parsed.data.pending, ...facts.pending]) {
    const clean = cleanTextField(item);
    if (clean !== '' && !pendingSet.has(clean)) {
      pendingSet.add(clean);
      pending.push(clean);
    }
  }

  const decisions = parsed.data.decisions.map(cleanTextField).filter((entry) => entry !== '');
  const narrative: CompactionSummaryNarrativeItem[] = parsed.data.narrative
    .map((item) => {
      const label = item.label === undefined ? undefined : cleanTextField(item.label);
      const text = cleanTextField(item.text);
      return text === ''
        ? null
        : {
            ...(label !== undefined && label !== '' ? { label } : {}),
            text,
          };
    })
    .filter((entry): entry is CompactionSummaryNarrativeItem => entry !== null);
  const clues = parsed.data.clues.map(cleanTextField).filter((entry) => entry !== '');
  const lead = cleanTextField(parsed.data.lead) || facts.userLines[0] || '';

  return compactionSummarySchema.parse({
    lead,
    decisions,
    tasks,
    pending,
    narrative,
    clues: clues.length > 0 ? clues : facts.clues,
    ...(facts.memoryCount > 0 ? { memoryCount: facts.memoryCount } : {}),
    source: 'model',
    generatedAt: Date.now(),
    startAt: facts.startAt,
    endAt: facts.endAt,
    messageCount: facts.messageCount,
  });
}

export function buildDeterministicCompactionSummary(facts: SegmentFacts): CompactionSummary {
  const lead =
    facts.userLines.length > 0
      ? `本段围绕「${clipText(facts.userLines[0] ?? '', 64)}」${facts.userLines.length > 1 ? `等 ${facts.userLines.length} 个问题` : ''}展开沟通${facts.tasks.length > 0 ? `，并同步推进了 ${facts.tasks.length} 项任务` : ''}。`
      : `本段共整理 ${facts.messageCount} 条压缩对话记录${facts.tasks.length > 0 ? `与 ${facts.tasks.length} 项关联任务` : ''}。`;

  const { decisions, narrative } = selectDeterministicSummaryLines({
    userLines: facts.userLines,
    assistantLines: facts.assistantLines,
  });

  const tasks: CompactionSummaryTaskRef[] = facts.tasks.map((task) => ({
    todoId: task.todoId,
    title: task.title,
  }));

  return compactionSummarySchema.parse({
    lead,
    decisions,
    tasks,
    pending: facts.pending,
    narrative,
    clues: facts.clues,
    ...(facts.memoryCount > 0 ? { memoryCount: facts.memoryCount } : {}),
    source: 'deterministic',
    generatedAt: Date.now(),
    startAt: facts.startAt,
    endAt: facts.endAt,
    messageCount: facts.messageCount,
  });
}

function defaultSummarizerFor(
  deps: CompactionSummaryDeps,
  scope: HistoryScope,
  projectId: string | null,
): CompactionSummarize | null {
  if (deps.summarize !== undefined) return deps.summarize;
  if (deps.box === undefined) return null;
  try {
    const providers = coordinatorProviders(
      { db: deps.db, box: deps.box },
      scope.teamId,
      projectId,
      null,
      scope.threadId,
    );
    if (providers === null) return null;
    const route = providers.summary;
    const binding = providerBinding({ db: deps.db, box: deps.box }, scope.teamId, route);
    const models = createLightweightModels();
    const keys = new Set<string>();
    models.useProvider(
      binding.config,
      async () => {
        const key = await binding.resolveKey();
        if (key) keys.add(key);
        return key;
      },
      binding.observe,
    );
    const thinkingLevel = thinkingLevelSchema.safeParse(route.thinkingLevel);
    return summarizerFor(
      models.models,
      {
        provider: route.provider,
        modelId: route.modelId,
        ...(thinkingLevel.success
          ? { thinkingLevel: thinkingLevel.data }
          : { thinkingLevel: null }),
      },
      {
        stage: 'compaction-summary',
        timeoutMs: SUMMARIZE_TIMEOUT_MS,
        scrub: (message) => {
          let result = message;
          for (const key of keys) result = result.split(key).join('[redacted]');
          return result;
        },
      },
    );
  } catch (error) {
    deps.logger?.warn(
      { event: 'compaction_summary_model_unavailable', threadId: scope.threadId, err: error },
      'compaction summary model unavailable; falling back to deterministic brief',
    );
    return null;
  }
}

function enrichSummaryTasks(
  db: Db,
  teamId: string,
  summary: CompactionSummary,
): CompactionSummaryResponse['summary'] {
  const todoIds = summary.tasks
    .map((task) => task.todoId)
    .filter((id): id is string => typeof id === 'string' && id !== '');
  const liveMap = new Map<string, { id: string; title: string; phase: Phase }>();
  if (todoIds.length > 0) {
    const rows = db
      .select({ id: todo.id, title: todo.title, phase: todo.phase })
      .from(todo)
      .where(and(eq(todo.teamId, teamId), inArray(todo.id, todoIds)))
      .all();
    for (const row of rows) {
      liveMap.set(row.id, row);
    }
  }
  const tasks: CompactionSummaryLiveTask[] = summary.tasks.map((task) => {
    const live = typeof task.todoId === 'string' ? liveMap.get(task.todoId) : undefined;
    return {
      todoId: live ? live.id : (task.todoId ?? null),
      title: live?.title ?? task.title,
      phase: live?.phase ?? null,
      note: task.note ?? null,
    };
  });
  return {
    ...summary,
    tasks,
  };
}

function segmentFacts(
  db: Db,
  scope: { readonly teamId: string; readonly threadId: string },
  range: { readonly after: number | null; readonly before: number },
): SegmentFacts {
  const rows = db
    .select({
      id: chiefMessage.id,
      role: chiefMessage.role,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, scope.threadId),
        lt(chiefMessage.createdAt, range.before),
        range.after === null ? undefined : sql`${chiefMessage.createdAt} > ${range.after}`,
      ),
    )
    .orderBy(asc(chiefMessage.createdAt), sql`rowid asc`)
    .all();
  return collectSegmentFacts(db, scope.teamId, rows);
}

function hasNothingToSummarize(facts: SegmentFacts): boolean {
  return facts.messageCount === 0 && facts.tasks.length === 0 && facts.pending.length === 0;
}

async function modelSummaryOf(
  deps: Pick<CompactionSummaryDeps, 'logger'>,
  threadId: string,
  facts: SegmentFacts,
  summarize: CompactionSummarize,
): Promise<CompactionSummary | null> {
  try {
    const raw = await summarize(buildSummaryPrompt(facts));
    return raw === null ? null : parseModelSummary(raw, facts);
  } catch (error) {
    deps.logger?.warn(
      { event: 'compaction_summary_failed', threadId, err: error },
      'compaction summary generation failed; falling back to deterministic brief',
    );
    return null;
  }
}

export async function summarizeUpToNow(
  deps: {
    readonly db: Db;
    readonly logger?: Pick<Logger, 'warn'> | undefined;
    readonly summarize: CompactionSummarize;
  },
  scope: { readonly teamId: string; readonly threadId: string },
): Promise<{ readonly boundaryAt: number; readonly summary: CompactionSummary } | null> {
  const newest = deps.db
    .select({ at: max(chiefMessage.createdAt) })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, scope.threadId))
    .get()?.at;
  if (newest === null || newest === undefined) return null;
  const facts = segmentFacts(deps.db, scope, {
    after: previousMarkerAt(deps.db, scope.threadId, newest + 1),
    before: newest + 1,
  });
  if (hasNothingToSummarize(facts)) return null;
  const summary = await modelSummaryOf(deps, scope.threadId, facts, deps.summarize);
  return summary === null ? null : { boundaryAt: newest, summary };
}

async function computeAndMaybeCacheSummary(
  deps: CompactionSummaryDeps,
  scope: HistoryScope,
  projectId: string | null,
  markerId: string,
  range: { readonly after: number | null; readonly before: number },
): Promise<CompactionSummaryResponse> {
  const facts = segmentFacts(deps.db, scope, range);
  if (hasNothingToSummarize(facts)) {
    return compactionSummaryResponseSchema.parse({ markerId, empty: true, summary: null });
  }
  const summarize = defaultSummarizerFor(deps, scope, projectId);
  const written =
    summarize === null ? null : await modelSummaryOf(deps, scope.threadId, facts, summarize);
  const summary = written ?? buildDeterministicCompactionSummary(facts);
  if (written !== null || summarize === null) {
    saveCompactionSummary(deps.db, scope.threadId, markerId, summary);
  }
  return compactionSummaryResponseSchema.parse({
    markerId,
    empty: false,
    summary: enrichSummaryTasks(deps.db, scope.teamId, summary),
  });
}

export async function readCompactionSummary(
  deps: CompactionSummaryDeps,
  scope: HistoryScope,
  markerId: string,
): Promise<CompactionSummaryResponse> {
  const thread = requireOwnThread(deps.db, scope);
  const marker = deps.db
    .select({
      id: chiefMessage.id,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, scope.threadId), eq(chiefMessage.id, markerId)))
    .get();
  const parsed = marker === undefined ? null : compactionMarkerOf(marker.content);
  if (marker === undefined || parsed === null) throw new HttpError(404, `compaction ${markerId}`);

  if (parsed.summary !== undefined) {
    return compactionSummaryResponseSchema.parse({
      markerId,
      empty: false,
      summary: enrichSummaryTasks(deps.db, scope.teamId, parsed.summary),
    });
  }

  const inFlight = inFlightFor(deps.db);
  const key = `${scope.threadId}:${markerId}`;
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing;

  const task = computeAndMaybeCacheSummary(deps, scope, thread.projectId, markerId, {
    after: previousMarkerAt(deps.db, scope.threadId, marker.createdAt),
    before: parsed.boundaryAt ?? marker.createdAt,
  }).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, task);
  return task;
}

export function scheduleCompactionSummary(
  deps: CompactionSummaryDeps,
  scope: HistoryScope,
  markerId: string | null,
): void {
  if (markerId === null) return;
  void readCompactionSummary(deps, scope, markerId).catch((error: unknown) => {
    deps.logger?.warn(
      {
        event: 'compaction_summary_prewarm_failed',
        threadId: scope.threadId,
        markerId,
        err: error,
      },
      'background compaction summary prewarm failed',
    );
  });
}
