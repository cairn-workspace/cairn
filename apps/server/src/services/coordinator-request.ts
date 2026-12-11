import {
  CHIEF_NOTICE_KIND,
  type ChiefNoticeContent,
  type CitedSegment,
  type CoordinatorCreateTodoParams,
  type CoordinatorUpdateTodoParams,
  derivePlaceholderTitle,
  isIssueSourcedTask,
  orchestratedTodoIdOf,
  type Phase,
  PLACEHOLDER_TITLE_FALLBACK,
  quoteSegments,
  RequestQuoteError,
  type RouteOverride,
  renderTaskText,
  segmentKey,
  type TaskRequest,
  type TaskSegment,
  type TodoOutputKind,
  type TodoRecord,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  type TurnOrigin,
} from '@cairn/shared';
import { and, desc, eq, inArray, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chief, chiefMessage, chiefThread, coordinatorInput, todo } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { includingArchived } from './active-records.js';
import { attachmentIdsInUserText } from './attachment-authorization.js';
import { taskLink } from './chief.js';
import { askQuestionContentOf, isPersonAnswered } from './chief-question-store.js';
import { existingCoordinatorThread } from './chief-rows.js';
import { insertChiefMessageOnce } from './chief-store.js';
import { inOwnerLanguage } from './coordinator-steps.js';
import { taskModelCandidates } from './providers.js';
import { resolveTaskReplyContext } from './task-reply-context.js';
import { createAutonomousTodo, type TodoDeps, updateAutonomousTodo } from './todos.js';
import { favoriteModelOf, readTopModels } from './top-models.js';

type TodoRow = typeof todo.$inferSelect;

export interface RequestCtx {
  teamId: string;
  threadId: string;
  turnMessageIds?: readonly string[];
}

const NO_OWNER_WORDS =
  "create_todo needs the owner's words: cite owner messages of this thread with messageIds, or a todo with sourceTodoId. Ask the owner with ask_user when there is nothing to cite.";

const CANDIDATE_PREVIEW_CHARS = 80;
const RECENT_OWNER_SCAN_LIMIT = 20;
const RECENT_OWNER_HINT_LIMIT = 5;

interface CitableCandidate {
  id: string;
  preview: string;
}

function citableCandidate(row: typeof chiefMessage.$inferSelect): CitableCandidate | null {
  if (row.id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)) return null;
  const question = askQuestionContentOf(row.content);
  if (question !== null && isPersonAnswered(question)) {
    const answerText = (question.answers ?? [])
      .map((answer) => answer.text ?? answer.choices?.join('、') ?? '')
      .filter((line) => line !== '')
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    return {
      id: row.id,
      preview: (answerText || '(answer)').slice(0, CANDIDATE_PREVIEW_CHARS),
    };
  }
  if (
    row.role !== 'user' ||
    row.origin === 'synthetic' ||
    row.origin === 'task-prompt' ||
    typeof row.content !== 'string' ||
    orchestratedTodoIdOf(row.content) !== null
  ) {
    return null;
  }
  return {
    id: row.id,
    preview: row.content.replace(/\s+/g, ' ').trim().slice(0, CANDIDATE_PREVIEW_CHARS),
  };
}

function invalidMessageIdHint(db: Db, ctx: RequestCtx): string {
  const turn = ctx.turnMessageIds ?? [];
  if (turn.length > 0) {
    const turnRows = db
      .select()
      .from(chiefMessage)
      .where(
        and(eq(chiefMessage.threadId, ctx.threadId), inArray(chiefMessage.id, [...new Set(turn)])),
      )
      .orderBy(chiefMessage.createdAt, chiefMessage.id)
      .all();
    const turnCandidates = turnRows
      .map(citableCandidate)
      .filter((entry): entry is CitableCandidate => entry !== null);
    if (turnCandidates.length === 1 && turnCandidates[0] !== undefined) {
      const only = turnCandidates[0];
      return ` Omit messageIds to cite this turn's owner message, or pass messageIds: ["${only.id}"] (${only.preview}).`;
    }
    if (turnCandidates.length > 1) {
      return ` Pass messageIds with valid owner message IDs from this turn:\n${turnCandidates.map((c) => `- ${c.id}: ${c.preview}`).join('\n')}`;
    }
  }
  const recentRows = db
    .select()
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, ctx.threadId))
    .orderBy(desc(chiefMessage.createdAt), desc(chiefMessage.id))
    .limit(RECENT_OWNER_SCAN_LIMIT)
    .all();
  const recent = recentRows
    .map(citableCandidate)
    .filter((entry): entry is CitableCandidate => entry !== null)
    .slice(0, RECENT_OWNER_HINT_LIMIT)
    .reverse();
  if (recent.length > 0) {
    return ` Valid recent owner message IDs in this thread:\n${recent.map((c) => `- ${c.id}: ${c.preview}`).join('\n')}`;
  }
  return ' There are no owner messages in this thread to cite; pass sourceTodoId or ask_user.';
}

function ownerIdsOfPromptRow(db: Db, ctx: RequestCtx, id: string): readonly string[] | null {
  if (!id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)) return null;
  const turn = db
    .select({ ownerMessageIds: coordinatorInput.ownerMessageIds })
    .from(coordinatorInput)
    .where(
      and(
        eq(coordinatorInput.stepId, id.slice(TRANSCRIPT_PROMPT_ROW_ID_PREFIX.length)),
        eq(coordinatorInput.threadId, ctx.threadId),
        eq(coordinatorInput.kind, 'initial'),
      ),
    )
    .orderBy(desc(coordinatorInput.createdAt))
    .get();
  const owned = turn?.ownerMessageIds ?? [];
  return owned.length > 0 ? owned : null;
}

function citedMessages(db: Db, ctx: RequestCtx, cited: readonly string[]): CitedSegment[] {
  if (new Set(cited).size !== cited.length) {
    throw new HttpError(400, 'message IDs must be unique');
  }
  const messageIds = [...new Set(cited.flatMap((id) => ownerIdsOfPromptRow(db, ctx, id) ?? [id]))];
  const rows = db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, ctx.threadId), inArray(chiefMessage.id, [...messageIds])))
    .all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  return messageIds.map((id) => {
    if (id.startsWith(TRANSCRIPT_PROMPT_ROW_ID_PREFIX)) {
      throw new HttpError(
        400,
        `message ${id} is a transcript prompt, not owner words.${invalidMessageIdHint(db, ctx)}`,
      );
    }
    const row = byId.get(id);
    const question = row === undefined ? null : askQuestionContentOf(row.content);
    if (question !== null && isPersonAnswered(question)) {
      const text = (question.answers ?? [])
        .map((answer) => answer.text ?? answer.choices?.join('、') ?? '')
        .filter((line) => line !== '')
        .join('\n');
      const source = {
        kind: 'answer' as const,
        threadId: ctx.threadId,
        requestId: id,
        span: 'whole' as const,
      };
      return { segment: { source, author: 'owner', sourceRef: null, text }, quoteSource: source };
    }
    if (
      row === undefined ||
      row.role !== 'user' ||
      row.origin === 'synthetic' ||
      row.origin === 'task-prompt' ||
      typeof row.content !== 'string'
    ) {
      throw new HttpError(
        400,
        `message ${id} is not an owner message of this thread.${invalidMessageIdHint(db, ctx)}`,
      );
    }
    const orchestrated = orchestratedTodoIdOf(row.content);
    if (orchestrated !== null) {
      throw new HttpError(
        400,
        `message ${id} is an orchestration request for todo ${orchestrated}: open_thread on it, or split it with sourceTodoId`,
      );
    }
    const source = {
      kind: 'chat' as const,
      threadId: ctx.threadId,
      messageId: id,
      span: 'whole' as const,
    };
    const context = resolveTaskReplyContext(db, ctx.threadId, id, row.content);
    return {
      segment: {
        source,
        author: 'owner',
        sourceRef: null,
        text: row.content,
        ...(context === undefined ? {} : { context }),
      },
      quoteSource: source,
    };
  });
}

function citedTodo(db: Db, ctx: RequestCtx, todoId: string): CitedSegment[] {
  const row = db
    .select()
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, ctx.teamId)))
    .get();
  if (row === undefined) throw new HttpError(404, `todo ${todoId}`);
  if (row.request !== null) {
    return row.request.segments.map((segment, index) => ({
      segment,
      quoteSource: { kind: 'todo', todoId, segment: index, span: 'whole' },
    }));
  }
  const thirdParty = isIssueSourcedTask(row);
  const source = { kind: 'todo' as const, todoId, segment: null, span: 'whole' as const };
  return [
    {
      segment: {
        source,
        author: thirdParty ? 'third-party' : 'owner',
        sourceRef: thirdParty ? row.sourceRef : null,
        text: row.spec,
      },
      quoteSource: source,
    },
  ];
}

function quoted(cited: readonly CitedSegment[], quotes: readonly string[]): TaskSegment[] {
  try {
    return quoteSegments(cited, quotes);
  } catch (error) {
    if (error instanceof RequestQuoteError) throw new HttpError(400, error.message);
    throw error;
  }
}

function ownerGrants(segments: readonly TaskSegment[], teamId: string): string[] {
  return [
    ...new Set(
      segments
        .filter((segment) => segment.author === 'owner')
        .flatMap((segment) => [
          segment.text,
          ...(segment.context?.messages ?? [])
            .filter((message) => message.role === 'user')
            .map((message) => message.text),
        ])
        .flatMap((text) => attachmentIdsInUserText(text, teamId)),
    ),
  ];
}

function splitSiblings(db: Db, teamId: string, keys: ReadonlySet<string>): TodoRow[] {
  return db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, teamId), isNotNull(todo.request), includingArchived()))
    .all()
    .filter((row) =>
      (row.request?.segments ?? []).some(
        (segment) => segment.source.span === 'quote' && keys.has(segmentKey(segment.source)),
      ),
    );
}

function requireTeamTodos(db: Db, teamId: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const found = db
    .select({ id: todo.id })
    .from(todo)
    .where(and(eq(todo.teamId, teamId), inArray(todo.id, [...ids]), includingArchived()))
    .all();
  const missing = ids.find((id) => !found.some((row) => row.id === id));
  if (missing !== undefined) throw new HttpError(404, `todo ${missing}`);
}

const LIVE_REQUEST_PHASES: readonly Phase[] = [
  'todo',
  'queued',
  'planning',
  'confirm',
  'building',
  'needs_input',
];
const CONTINUABLE_PHASES: readonly Phase[] = ['failed', 'stopped'];
const TWIN_TEXT_MIN_CHARS = 24;

const normText = (text: string) => text.normalize('NFC').trim();

interface RequestCover {
  whole: Map<string, Set<string>>;
  quote: Map<string, string[]>;
  texts: Set<string>;
}

function coverOf(segments: readonly TaskSegment[]): RequestCover {
  const whole = new Map<string, Set<string>>();
  const quote = new Map<string, string[]>();
  const texts = new Set<string>();
  for (const segment of segments) {
    const key = segmentKey(segment.source);
    const text = normText(segment.text);
    texts.add(text);
    if (segment.source.span === 'whole') {
      const set = whole.get(key) ?? new Set<string>();
      set.add(text);
      whole.set(key, set);
    } else {
      const list = quote.get(key) ?? [];
      list.push(text);
      quote.set(key, list);
    }
  }
  return { whole, quote, texts };
}

function stripReadOnlyPrefix(text: string): string {
  if (text.startsWith('只读：')) return text.slice('只读：'.length);
  if (text.startsWith('Read-only: ')) return text.slice('Read-only: '.length);
  return text;
}

function unionCovers(source: string | null, outers: readonly string[], inner: string): boolean {
  if (source === null) {
    const innerCore = stripReadOnlyPrefix(inner);
    return outers.some(
      (outer) => outer.includes(inner) || stripReadOnlyPrefix(outer).includes(innerCore),
    );
  }
  const targets = innerTargetSpans(source, inner);
  if (targets.length === 0) {
    const innerCore = stripReadOnlyPrefix(inner);
    return outers.some(
      (outer) => outer.includes(inner) || stripReadOnlyPrefix(outer).includes(innerCore),
    );
  }
  const covered = new Array<boolean>(source.length).fill(false);
  for (const outer of outers) {
    for (const [start, end] of outerCoverSpans(source, outer)) {
      covered.fill(true, start, end);
    }
  }
  return targets.some(([start, end]) => {
    for (let i = start; i < end; i += 1) if (covered[i] !== true) return false;
    return true;
  });
}

function dupCovered(inner: TaskSegment, cover: RequestCover, source: string | null): boolean {
  const key = segmentKey(inner.source);
  const text = normText(inner.text);
  const whole = cover.whole.get(key);
  if (whole !== undefined) {
    for (const outer of whole) {
      if (outer === text) return true;
      if (outer !== stripReadOnlyPrefix(outer) && stripReadOnlyPrefix(outer) === text) {
        return true;
      }
    }
  }
  if (text.length >= TWIN_TEXT_MIN_CHARS && cover.texts.has(text)) return true;
  const quotes = cover.quote.get(key) ?? [];
  return quotes.length > 0 && unionCovers(source, quotes, text);
}

function continuedCovered(inner: TaskSegment, cover: RequestCover): boolean {
  const key = segmentKey(inner.source);
  const text = normText(inner.text);
  const core = stripReadOnlyPrefix(text);
  if ((cover.whole.get(key)?.size ?? 0) > 0) return true;
  if (text.length >= TWIN_TEXT_MIN_CHARS && cover.texts.has(text)) return true;
  return (cover.quote.get(key) ?? []).some(
    (outer) => outer.includes(text) || (core !== '' && stripReadOnlyPrefix(outer).includes(core)),
  );
}

function requestTwins(db: Db, teamId: string): { row: TodoRow; segments: TaskSegment[] }[] {
  return db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, teamId), isNotNull(todo.request), includingArchived()))
    .all()
    .flatMap((row) =>
      row.request === null || row.request.segments.length === 0
        ? []
        : [{ row, segments: row.request.segments }],
    );
}

function requireUncoveredRequest(
  db: Db,
  ctx: RequestCtx,
  params: { projectId: string; sourceTodoId?: string },
  cited: readonly CitedSegment[],
  segments: readonly TaskSegment[],
): { predecessors: TodoRow[] } {
  const twins = requestTwins(db, ctx.teamId);
  const live = twins.filter(
    ({ row }) =>
      row.id !== params.sourceTodoId &&
      row.archivedAt === null &&
      LIVE_REQUEST_PHASES.includes(row.phase),
  );
  const liveCover = coverOf(live.flatMap(({ segments: twinSegments }) => twinSegments));
  const sources = new Map<string, string>();
  for (const c of cited) sources.set(segmentKey(c.quoteSource), normText(c.segment.text));
  for (const { segments: twinSegments } of twins) {
    for (const segment of twinSegments) {
      if (segment.source.span === 'whole') {
        sources.set(segmentKey(segment.source), normText(segment.text));
      }
    }
  }
  const holders = live
    .filter(({ segments: twinSegments }) =>
      segments.some((inner) => {
        const key = segmentKey(inner.source);
        const text = normText(inner.text);
        return twinSegments.some(
          (outer) =>
            segmentKey(outer.source) === key ||
            (text.length >= TWIN_TEXT_MIN_CHARS && normText(outer.text) === text),
        );
      }),
    )
    .map(({ row }) => row.id);
  if (
    segments.every((inner) =>
      dupCovered(inner, liveCover, sources.get(segmentKey(inner.source)) ?? null),
    )
  ) {
    throw new HttpError(
      409,
      `this request is already covered by ${holders.join(', ')}: open that task, steer it, or archive it first. Nothing was created.`,
    );
  }
  const newCover = coverOf(segments);
  const predecessors = twins
    .filter(
      ({ row, segments: twinSegments }) =>
        row.archivedAt === null &&
        CONTINUABLE_PHASES.includes(row.phase) &&
        row.supersededBy === null &&
        twinSegments.every((inner) => continuedCovered(inner, newCover)),
    )
    .map(({ row }) => row);
  return { predecessors };
}

function defaultQuoteIds(db: Db, ctx: RequestCtx): string[] {
  const turn = ctx.turnMessageIds ?? [];
  if (turn.length === 0) return [];
  const turnSet = new Set(turn);
  const picked = db
    .select()
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, ctx.threadId),
        eq(chiefMessage.role, 'user'),
        inArray(chiefMessage.id, [...turnSet]),
      ),
    )
    .orderBy(chiefMessage.createdAt, chiefMessage.id)
    .all();
  const answered = turn.filter((id) => !picked.some((row) => row.id === id));
  const ids = [...picked.map((row) => row.id), ...answered];
  if (picked.length <= 1) return ids;
  const preview = (id: string) => {
    const content = picked.find((row) => row.id === id)?.content;
    const text = typeof content === 'string' ? content.replace(/\s+/g, ' ').trim() : '(answer)';
    return `- ${id}: ${text.slice(0, CANDIDATE_PREVIEW_CHARS)}`;
  };
  throw new HttpError(
    400,
    `messageIds omitted, but ${ids.length} owner messages in this turn could be this task's request. Nothing was created. Pass messageIds with the ones that state this task's request:\n${ids.map(preview).join('\n')}`,
  );
}

const DISPATCH_PREFIX_SCAN_CHARS = 180;
const MIN_DISPATCH_SUFFIX_CHARS = 4;
const EXPLICIT_DISPATCH_WRAPPER_RE =
  /(?:订阅里|跑(?:一?[个条])?[^，,:：\n]{0,20}?(?:小)?任务|建(?:一?[个条])?[^，,:：\n]{0,20}?(?:小)?任务|run a (?:read[- ]?only |small |quick )?task|dispatch a (?:read[- ]?only |small |quick )?task)/i;
const ZH_DISPATCH_CLAUSE_RE =
  /^(?:(?:请|帮我|麻烦)?(?:在\s*[^，,:：\n]{1,40}\s*上\s*[，,]?\s*)?用\s*[^，,:：\n]{1,80}?(?:跑|做|建|开|起|派|执行|安排|拉起)(?:一?[个条])?[^，,:：\n]{0,20}?(?:小)?任务|(?:请|帮我|麻烦)?在\s*[^，,:：\n]{1,40}\s*上(?:用\s*[^，,:：\n]{1,60}?)?(?:跑|做|建|开|起|派|执行|安排|拉起)(?:一?[个条])?[^，,:：\n]{0,20}?(?:小)?任务)\s*[，,:：]\s*/;
const EN_DISPATCH_CLAUSE_RE =
  /^(?:(?:(?:on|using)\s+[^,:\n]{1,40},\s*)?(?:please\s+)?(?:use|using)\s+[^,:\n]{1,80}?\s+to\s+(?:run|create|start|dispatch|execute)\s+a\s+(?:read[- ]?only\s+|small\s+|quick\s+)?task(?:\s+on\s+[^,:\n]{1,40})?|(?:please\s+)?(?:run|create|start|dispatch)\s+a\s+(?:read[- ]?only\s+|small\s+|quick\s+)?task\s+(?:on|using|with)\s+[^,:\n]{1,80}?)\s*[,:]\s*/i;
const SUFFIX_HAS_READ_ONLY_RE =
  /只读|不要改|不改(?:动)?(?:任何)?(?:文件|代码)|勿改|read[- ]?only|readonly|do not modify|don't modify/i;

export function stripLeadingDispatchClause(
  text: string,
  opts: { hasModelOverride?: boolean; hasMachineOverride?: boolean } = {},
): string {
  const trimmed = text.trimStart();
  const head = trimmed.slice(0, DISPATCH_PREFIX_SCAN_CHARS);
  const zhMatch = ZH_DISPATCH_CLAUSE_RE.exec(head);
  const enMatch = zhMatch === null ? EN_DISPATCH_CLAUSE_RE.exec(head) : null;
  const match = zhMatch ?? enMatch;
  if (match === null) return text;
  const prefix = match[0];
  const hasRouteOverride = opts.hasModelOverride === true || opts.hasMachineOverride === true;
  if (!hasRouteOverride && !EXPLICIT_DISPATCH_WRAPPER_RE.test(prefix)) return text;
  const suffix = trimmed.slice(prefix.length).trimStart();
  if (suffix.replace(/\s+/g, '').length < MIN_DISPATCH_SUFFIX_CHARS) return text;
  if (SUFFIX_HAS_READ_ONLY_RE.test(suffix)) return suffix;
  if (prefix.includes('只读')) return `只读：${suffix}`;
  if (/\bread[- ]?only\b|\breadonly\b/i.test(prefix)) return `Read-only: ${suffix}`;
  return suffix;
}

function leadingDispatchBodyStart(source: string): number | null {
  const leadWs = source.length - source.trimStart().length;
  const trimmed = source.slice(leadWs);
  const head = trimmed.slice(0, DISPATCH_PREFIX_SCAN_CHARS);
  const match = ZH_DISPATCH_CLAUSE_RE.exec(head) ?? EN_DISPATCH_CLAUSE_RE.exec(head);
  if (match === null) return null;
  return leadWs + match[0].length;
}

function outerCoverSpans(source: string, outer: string): [number, number][] {
  const spans: [number, number][] = [];
  if (outer !== '') {
    let from = source.indexOf(outer);
    while (from !== -1) {
      spans.push([from, from + outer.length]);
      from = source.indexOf(outer, from + 1);
    }
  }
  const bodyStart = leadingDispatchBodyStart(source);
  const core = stripReadOnlyPrefix(outer);
  if (bodyStart !== null && core !== '' && source.slice(bodyStart).startsWith(core)) {
    spans.push([0, bodyStart + core.length]);
  } else if (spans.length === 0 && core !== outer && core !== '') {
    let from = source.indexOf(core);
    while (from !== -1) {
      spans.push([from, from + core.length]);
      from = source.indexOf(core, from + 1);
    }
  }
  return spans;
}

function innerTargetSpans(source: string, inner: string): [number, number][] {
  const spans: [number, number][] = [];
  if (inner !== '') {
    let from = source.indexOf(inner);
    while (from !== -1) {
      spans.push([from, from + inner.length]);
      from = source.indexOf(inner, from + 1);
    }
  }
  if (spans.length > 0) return spans;
  const bodyStart = leadingDispatchBodyStart(source);
  const core = stripReadOnlyPrefix(inner);
  if (bodyStart !== null && core !== '' && source.slice(bodyStart).startsWith(core)) {
    return [[bodyStart, bodyStart + core.length]];
  }
  if (core !== inner && core !== '') {
    let from = source.indexOf(core);
    while (from !== -1) {
      spans.push([from, from + core.length]);
      from = source.indexOf(core, from + 1);
    }
  }
  return spans;
}

function uncoveredCitedText(
  cited: readonly CitedSegment[],
  quoted: readonly TaskSegment[],
): string[] {
  return cited.flatMap((c) => {
    const text = c.segment.text.normalize('NFC');
    const key = segmentKey(c.quoteSource);
    const covered = new Array<boolean>(text.length).fill(false);
    for (const q of quoted) {
      if (segmentKey(q.source) !== key) continue;
      for (const [start, end] of outerCoverSpans(text, normText(q.text))) {
        covered.fill(true, start, end);
      }
    }
    return text
      .split('')
      .map((unit, i) => (covered[i] ? '\n' : unit))
      .join('')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => /[\p{L}\p{N}]/u.test(line));
  });
}

export interface ContinuedRequest {
  predecessors: { id: string; title: string; phase: Phase }[];
}

type CitingParams = Pick<CoordinatorCreateTodoParams, 'messageIds' | 'sourceTodoId'>;

function citedRequest(db: Db, ctx: RequestCtx, params: CitingParams): CitedSegment[] {
  const messageIds = params.messageIds ?? defaultQuoteIds(db, ctx);
  if (params.sourceTodoId === undefined && messageIds.length === 0) {
    throw new HttpError(400, NO_OWNER_WORDS);
  }
  return params.sourceTodoId !== undefined
    ? citedTodo(db, ctx, params.sourceTodoId)
    : citedMessages(db, ctx, messageIds);
}

export function citedRequestText(db: Db, ctx: RequestCtx, params: CitingParams): string {
  return citedRequest(db, ctx, params)
    .flatMap(({ segment }) => [
      segment.text,
      ...(segment.context?.messages ?? [])
        .filter((message) => message.role === 'user')
        .map((message) => message.text),
    ])
    .join('\n');
}

/**
 * A direct dispatch the Coordinator wrote itself: the tool parameters carry the
 * title and the full worker instructions, so no owner message is cited and the
 * verbatim request rules do not apply. The task still belongs to this thread
 * (`orchestration`) and shows in its project.
 */
export function createDispatchTaskTodo(
  deps: TodoDeps,
  ctx: RequestCtx,
  params: {
    projectId: string;
    title: string;
    prompt: string;
    output: TodoOutputKind;
    createdBy: string | null;
    ownerId: string;
    turnOrigin?: TurnOrigin;
  },
): TodoRecord {
  return createAutonomousTodo(deps, {
    teamId: ctx.teamId,
    projectId: params.projectId,
    title: params.title,
    spec: params.prompt,
    output: params.output,
    createdBy: params.createdBy,
    ownerId: params.ownerId,
    turnOrigin: params.turnOrigin ?? 'woken',
    orchestration: { threadId: ctx.threadId },
  });
}

export function createRequestTodo(
  deps: TodoDeps,
  ctx: RequestCtx,
  params: CoordinatorCreateTodoParams & { projectId: string },
  provenance: { createdBy: string | null; ownerId: string; turnOrigin?: TurnOrigin },
): TodoRecord & { uncovered?: string[]; continued?: ContinuedRequest } {
  const { db } = deps;
  let model: RouteOverride['model'];
  if (params.model !== undefined) {
    const candidates = taskModelCandidates({ db }, ctx.teamId);
    const qualified = candidates.filter((row) => `${row.provider}/${row.modelId}` === params.model);
    const matches =
      qualified.length > 0 ? qualified : candidates.filter((row) => row.modelId === params.model);
    if (matches.length !== 1 || matches[0] === undefined) {
      throw new HttpError(
        400,
        matches.length > 1
          ? `model ${params.model} is ambiguous; pass provider/modelId: ${matches.map((row) => `${row.provider}/${row.modelId}`).join(', ')}`
          : `model ${params.model} is not a configured model; consult models or omit model.`,
      );
    }
    const selected = matches[0];
    const favorite = favoriteModelOf(readTopModels(db, ctx.teamId).models, selected);
    model = {
      provider: selected.provider,
      modelId: selected.modelId,
      thinkingLevel: favorite?.thinkingLevel ?? null,
    };
  }
  const cited = citedRequest(db, ctx, params);
  const rawSegments =
    params.quotes === undefined ? cited.map((c) => c.segment) : quoted(cited, params.quotes);
  const routeOverride: RouteOverride | undefined =
    params.machine !== undefined || params.platform !== undefined || model !== undefined
      ? {
          ...(model !== undefined ? { model } : {}),
          ...(params.machine !== undefined ? { machineId: params.machine } : {}),
          ...(params.platform !== undefined
            ? { requiredCapabilities: { os: params.platform } }
            : {}),
        }
      : undefined;
  const stripOpts = {
    hasModelOverride: routeOverride?.model !== undefined,
    hasMachineOverride: routeOverride?.machineId !== undefined,
  };
  const segments = rawSegments.map((segment, index) =>
    index === 0 && segment.author === 'owner'
      ? { ...segment, text: stripLeadingDispatchClause(segment.text, stripOpts) }
      : segment,
  );
  const { predecessors } = requireUncoveredRequest(db, ctx, params, cited, segments);
  requireTeamTodos(db, ctx.teamId, params.dependsOn ?? []);
  const keys = new Set(cited.map((c) => segmentKey(c.quoteSource)));
  const siblings = params.quotes === undefined ? [] : splitSiblings(db, ctx.teamId, keys);
  const summaryTitle =
    params.title === undefined || !inOwnerLanguage(db, ctx.threadId, params.title)
      ? ''
      : derivePlaceholderTitle(params.title);
  const request: TaskRequest = {
    segments,
    siblings: siblings.map((row) => row.id),
    difficulty: null,
    titleSource: summaryTitle !== '' ? 'coordinator' : (segments[0]?.author ?? 'owner'),
    titleSourceRef: summaryTitle !== '' ? null : (segments[0]?.sourceRef ?? null),
    ...(params.briefing !== undefined ? { briefing: params.briefing } : {}),
  };
  const record = createAutonomousTodo(deps, {
    teamId: ctx.teamId,
    projectId: params.projectId,
    title:
      summaryTitle ||
      derivePlaceholderTitle(
        segments[0]?.context?.messages.find((message) => message.role === 'user')?.text ??
          segments[0]?.text ??
          '',
      ) ||
      PLACEHOLDER_TITLE_FALLBACK,
    spec: renderTaskText(request),
    createdBy: provenance.createdBy,
    ownerId: provenance.ownerId,
    turnOrigin: provenance.turnOrigin ?? 'woken',
    orchestration: { threadId: ctx.threadId },
    request,
    userSpecAttachmentIds: ownerGrants(segments, ctx.teamId),
    ...(params.dependsOn !== undefined || params.blockedBy !== undefined
      ? { blockedBy: [...(params.dependsOn ?? []), ...(params.blockedBy ?? [])] }
      : {}),
    ...(params.priority === 'first' ? { orderFirst: true } : {}),
    ...(params.output !== undefined ? { output: params.output } : {}),
    ...(routeOverride !== undefined ? { routeOverride } : {}),
  });
  for (const sibling of siblings) {
    if (sibling.request === null) continue;
    db.update(todo)
      .set({ request: { ...sibling.request, siblings: [...sibling.request.siblings, record.id] } })
      .where(eq(todo.id, sibling.id))
      .run();
  }
  const { marked, notices } =
    predecessors.length === 0
      ? { marked: [], notices: [] }
      : db.transaction(() => {
          const superseded: TodoRow[] = [];
          for (const row of predecessors) {
            const changed = db
              .update(todo)
              .set({ supersededBy: record.id, v: row.v + 1 })
              .where(and(eq(todo.id, row.id), isNull(todo.supersededBy)))
              .run();
            if (changed.changes === 1) superseded.push(row);
          }
          const notices = superseded.map((row) => ({
            id: `request-twin-${record.id}-${row.id}`,
            role: 'system' as const,
            content: JSON.stringify({
              kind: CHIEF_NOTICE_KIND,
              message: '',
              provenance: `request-twin:${row.id}`,
              copy: {
                key: 'request_twin_notice',
                vars: {
                  earlier: taskLink(row.id, row.title),
                  new: taskLink(record.id, record.title),
                },
              },
            }),
            projectId: record.projectId,
            createdAt: nowMs(),
          }));
          for (const notice of notices) {
            db.insert(chiefMessage)
              .values({ ...notice, threadId: ctx.threadId })
              .onConflictDoNothing()
              .run();
          }
          return { marked: superseded, notices };
        });
  for (const notice of notices) deps.convHub?.publishMessage(ctx.threadId, notice);
  copyIntoProjectChannel(deps, ctx.threadId, record);
  const enriched =
    marked.length === 0
      ? record
      : {
          ...record,
          continued: {
            predecessors: marked.map((row) => ({
              id: row.id,
              title: row.title,
              phase: row.phase,
            })),
          },
        };
  if (params.quotes === undefined) return enriched;
  const allQuoted = [...siblings.flatMap((row) => row.request?.segments ?? []), ...rawSegments];
  return { ...enriched, uncovered: uncoveredCitedText(cited, allQuoted) };
}

function copyIntoProjectChannel(
  deps: TodoDeps,
  threadId: string,
  record: Pick<TodoRecord, 'id' | 'title' | 'projectId'>,
): void {
  const asking = deps.db.select().from(chiefThread).where(eq(chiefThread.id, threadId)).get();
  if (asking === undefined || asking.projectId !== null || record.projectId === null) return;
  const chiefRow = deps.db.select().from(chief).where(eq(chief.id, asking.chiefId)).get();
  const channel =
    chiefRow === undefined
      ? undefined
      : existingCoordinatorThread(deps, chiefRow, record.projectId);
  if (channel === undefined) return;
  const stored = insertChiefMessageOnce(deps.db, {
    id: `main-copy-${record.id}`,
    threadId: channel.id,
    role: 'system',
    content: JSON.stringify({
      kind: CHIEF_NOTICE_KIND,
      message: '',
      provenance: `main-copy:${record.id}`,
      copy: { key: 'main_task_copy_notice', vars: { task: taskLink(record.id, record.title) } },
    } satisfies ChiefNoticeContent),
    projectId: record.projectId,
    createdAt: nowMs(),
  });
  if (stored !== null) deps.convHub?.publishMessage(channel.id, stored);
}

function appendableRow(
  db: Db,
  ctx: RequestCtx,
  todoId: string,
): TodoRow & { request: TaskRequest } {
  const row = db
    .select()
    .from(todo)
    .where(and(eq(todo.id, todoId), eq(todo.teamId, ctx.teamId)))
    .get();
  if (row === undefined) throw new HttpError(404, `todo ${todoId}`);
  if (row.request === null) {
    throw new HttpError(
      409,
      `todo ${todoId} has no cited request; forward the owner's words with message_thread`,
    );
  }
  if (row.phase !== 'todo' || row.latestBuildId !== null) {
    throw new HttpError(
      409,
      `todo ${todoId} has started; forward the owner's words with message_thread`,
    );
  }
  return { ...row, request: row.request };
}

export function updateRequestTodo(
  deps: TodoDeps,
  ctx: RequestCtx,
  params: CoordinatorUpdateTodoParams,
): TodoRecord | null {
  const { db } = deps;
  const citedIds = params.replaceMessageIds ?? params.addMessageIds;
  const added =
    citedIds === undefined ? null : citedMessages(db, ctx, citedIds).map((c) => c.segment);
  const row = added !== null ? appendableRow(db, ctx, params.todoId) : null;
  const summaryTitle =
    params.title === undefined ? undefined : derivePlaceholderTitle(params.title);
  if (params.title !== undefined && summaryTitle === '') {
    throw new HttpError(400, 'invalid params.title: expected non-empty summary');
  }
  if (params.title !== undefined && !inOwnerLanguage(db, ctx.threadId, params.title)) {
    throw new HttpError(
      400,
      "invalid params.title: write the title in the language of the owner's latest message",
    );
  }
  if (summaryTitle !== undefined && row === null) {
    const existing = db
      .select({ id: todo.id, request: todo.request })
      .from(todo)
      .where(and(eq(todo.id, params.todoId), eq(todo.teamId, ctx.teamId)))
      .get();
    if (existing === undefined) throw new HttpError(404, `todo ${params.todoId}`);
    if (existing.request === null) {
      throw new HttpError(
        409,
        `todo ${params.todoId} has no cited request; summary titles are only for Coordinator-created request tasks`,
      );
    }
  }
  const replacing = params.replaceMessageIds !== undefined;
  const segments =
    row === null
      ? null
      : added === null
        ? row.request.segments
        : replacing
          ? added
          : [...row.request.segments, ...added];
  const request: TaskRequest | null =
    row === null || segments === null
      ? null
      : {
          ...row.request,
          segments,
        };
  const grants =
    row === null || added === null
      ? undefined
      : [
          ...new Set([
            ...(replacing ? [] : row.userSpecAttachmentIds),
            ...ownerGrants(added, ctx.teamId),
          ]),
        ];
  return db.transaction(() => {
    if (row !== null && request !== null) {
      db.update(todo).set({ request }).where(eq(todo.id, row.id)).run();
    }
    return updateAutonomousTodo(
      deps,
      params.todoId,
      {
        ...(summaryTitle !== undefined ? { title: summaryTitle } : {}),
        ...(params.blockedBy !== undefined ? { blockedBy: params.blockedBy } : {}),
        ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
        ...(added !== null && request !== null ? { spec: renderTaskText(request) } : {}),
      },
      summaryTitle !== undefined
        ? {
            textWriter: 'coordinator-title',
            ...(grants !== undefined ? { userSpecAttachmentIds: grants } : {}),
          }
        : row !== null
          ? {
              textWriter: 'request-service',
              ...(grants !== undefined ? { userSpecAttachmentIds: grants } : {}),
            }
          : {},
    );
  });
}
