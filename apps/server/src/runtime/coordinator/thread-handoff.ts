import {
  type ChiefThread,
  conversationAppHref,
  formatHandoffMemoMarkdown,
  HANDOFF_MEMO_ROW_KIND,
  type HandoffMemo,
  type HandoffOpenTodo,
  isChiefSideThreadId,
  newChiefThreadId,
  redactPostContent,
} from '@cairn/shared';
import { and, asc, desc, eq, isNull, ne } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chief, chiefMessage, chiefThread, schedule, session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, newUuidv7, nowMs } from '../../lib/ids.js';
import { isValidTimezone } from '../../state/schedules/schedules.js';
import {
  type ChiefDeps,
  chiefToolDefHashes,
  ensureChief,
  type ThreadRow,
} from './coordinator-store.js';
import {
  extractText,
  getChiefThread,
  pickedProjectOf,
  promptWithPickedProject,
  rememberChiefTimeZone,
  requireCoordinatorRule,
  requireUnarchivedProject,
  requireWritableThread,
} from './helpers.js';
import { toLiveChiefThreadRecord } from './status.js';
import { enqueueChiefStep } from './steps.js';
import { filterActiveWatches } from './watch-store.js';

export interface ChiefHandoffInput {
  readonly threadId: string;
  readonly focus?: string | null | undefined;
  readonly projectId?: string | null | undefined;
  readonly clientMessageId?: string | undefined;
  readonly tz?: string | undefined;
}

export interface ChiefHandoffPayload {
  readonly sourceThreadId: string;
  readonly sourceThreadHref: string;
  readonly memo: HandoffMemo;
  readonly markdown: string;
}

export interface ChiefHandoffResult {
  readonly thread: ChiefThread;
  readonly message: {
    readonly id: string;
    readonly role: 'user';
    readonly content: string;
    readonly createdAt: number;
    readonly clientMessageId?: string | null;
  };
  readonly sourceThreadId: string;
  readonly sourceThreadHref: string;
  readonly memo: HandoffMemo;
  readonly markdown: string;
  readonly handoff: ChiefHandoffPayload;
}

const MAX_RECENT_MESSAGES = 40;
const MAX_DECISIONS = 8;
const MAX_KEY_FILES = 16;
const MAX_OPEN_TODOS = 25;
const MAX_LINE_CHARS = 240;

const FENCED_BLOCK_RE = /```[\s\S]*?```|~~~[\s\S]*?~~~/g;
const NOISE_LINE_RE =
  /^(?:DEBUG|TRACE|INFO|WARN|ERROR)\b|\bat\s+\S+:\d+:\d+\b|^\s*stack\s*frame\b/i;
const LIST_MARKER_RE = /^(?:[-*•·]\s+|\d+[.)、]\s*)/;
const LEADING_EMPHASIS_RE = /^[*_`]+/;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const DECISION_LINE_RE =
  /^(?:decision|decided|conclusion|agreed|chosen|kept|keep|use|using|switched|migrated|implemented|updated)\b|^(?:决定|结论|决议|已确认|确认采用|采用|选用|保留|保持|切换到|改用|已切换|已迁移|已实现|已更新|约定|定案)|(?:决定|结论|决议)\s*[:：是]/i;
const VERIFICATION_LINE_RE =
  /\b(?:verification|verified|typecheck|vitest|pytest|biome|lint|build|tests?)\b.*\b(?:pass(?:ed|ing)?|fail(?:ed|ing)?|green|red|pending|ok)\b|\bverification\s*:|(?:验证(?:结果)?|核验|测试结果)\s*[:：]|(?:验证|测试|单测|构建|编译|检查|typecheck|vitest|pytest|biome|lint|build|tests?).*(?:通过|失败|报错|绿灯|红灯|待验证|已验证|pass(?:ed|ing)?|fail(?:ed|ing)?|green|red|pending|ok)/iu;
const VERIFICATION_LABEL_RE = /^(?:verification|验证(?:结果)?|核验|测试结果)\s*[:：]\s*/i;
const REPO_FILE_RE =
  /\b((?:apps|packages|scripts|docs|src|test)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,12})\b/g;

function clampText(value: string, maxChars: number): string {
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars - 3).trimEnd()}...`;
}

function stripFencedBlocks(text: string): string {
  return text.replace(FENCED_BLOCK_RE, '\n');
}

function cleanProseLines(rawText: string): string[] {
  const stripped = stripFencedBlocks(rawText);
  const lines: string[] = [];
  for (const raw of stripped.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.length > 500 || NOISE_LINE_RE.test(line)) continue;
    lines.push(line);
  }
  return lines;
}

function extractKeyFiles(messages: ReadonlyArray<{ text: string }>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const msg of messages) {
    const cleaned = stripFencedBlocks(msg.text);
    for (const line of cleaned.split(/\r?\n/)) {
      if (NOISE_LINE_RE.test(line.trim())) continue;
      REPO_FILE_RE.lastIndex = 0;
      for (;;) {
        const match = REPO_FILE_RE.exec(line);
        if (match === null) break;
        const candidate = match[1] ?? '';
        if (candidate === '' || candidate.includes('..') || seen.has(candidate)) continue;
        seen.add(candidate);
        out.push(candidate);
        if (out.length >= MAX_KEY_FILES) return out;
      }
    }
  }
  return out;
}

function extractDecisions(messages: ReadonlyArray<{ role: string; text: string }>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    for (const line of cleanProseLines(msg.text)) {
      const hasListMarker = LIST_MARKER_RE.test(line);
      const stripped = line.replace(LIST_MARKER_RE, '');
      const unwrapped = stripped.replace(LEADING_EMPHASIS_RE, '');
      if (VERIFICATION_LINE_RE.test(unwrapped)) continue;
      if (!DECISION_LINE_RE.test(unwrapped) && !hasListMarker) continue;
      const normalized = clampText(stripped, MAX_LINE_CHARS);
      const minChars = CJK_CHAR_RE.test(normalized) ? 4 : 8;
      if (normalized.length < minChars || seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(normalized);
      if (out.length >= MAX_DECISIONS) return out;
    }
  }
  return out;
}

function extractVerificationStatus(
  messages: ReadonlyArray<{ role: string; text: string }>,
): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg === undefined || msg.role !== 'assistant') continue;
    const lines = cleanProseLines(msg.text);
    for (let j = lines.length - 1; j >= 0; j -= 1) {
      const line = lines[j] ?? '';
      const stripped = line.replace(LIST_MARKER_RE, '').replace(LEADING_EMPHASIS_RE, '');
      if (VERIFICATION_LINE_RE.test(stripped)) {
        return clampText(
          stripped.replace(VERIFICATION_LABEL_RE, '').replace(/^[*_`]+\s*/, ''),
          MAX_LINE_CHARS,
        );
      }
    }
  }
  return 'Not verified yet';
}

function deriveGoal(
  focus: string | null | undefined,
  messages: ReadonlyArray<{ role: string; text: string }>,
  fallbackTitle: string,
): string {
  const trimmedFocus = (focus ?? '').trim();
  if (trimmedFocus !== '') return clampText(trimmedFocus, MAX_LINE_CHARS);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg === undefined || msg.role !== 'user') continue;
    const lines = cleanProseLines(msg.text).filter((line) => !/^\/handoff\b/i.test(line));
    if (lines[0] !== undefined) return clampText(lines[0], MAX_LINE_CHARS);
  }
  return clampText(fallbackTitle || 'Continue coordinator work', MAX_LINE_CHARS);
}

export function buildThreadHandoffMemo(
  db: Db,
  sourceThread: Pick<ThreadRow, 'id' | 'teamId' | 'projectId' | 'title'>,
  opts: {
    focus?: string | null | undefined;
    projectId?: string | null | undefined;
    now?: number;
  } = {},
): { readonly memo: HandoffMemo; readonly markdown: string } {
  const now = opts.now ?? nowMs();
  const rawRows = db
    .select({
      role: chiefMessage.role,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, sourceThread.id))
    .orderBy(desc(chiefMessage.createdAt))
    .limit(MAX_RECENT_MESSAGES)
    .all()
    .reverse();

  const messages = rawRows
    .map((row) => ({
      role: row.role,
      text: String(redactPostContent(extractText(row.content))),
    }))
    .filter((entry) => entry.text.trim() !== '');

  const scopeProjectId = sourceThread.projectId ?? opts.projectId ?? null;
  const todoConditions = [
    eq(todo.teamId, sourceThread.teamId),
    isNull(todo.archivedAt),
    ne(todo.phase, 'done'),
  ];
  if (scopeProjectId !== null) {
    todoConditions.push(eq(todo.projectId, scopeProjectId));
  }

  const openTodoRows = db
    .select({
      id: todo.id,
      seqNum: todo.seqNum,
      title: todo.title,
      phase: todo.phase,
      projectId: todo.projectId,
    })
    .from(todo)
    .where(and(...todoConditions))
    .orderBy(asc(todo.seqNum))
    .limit(MAX_OPEN_TODOS)
    .all();

  const openTodos: HandoffOpenTodo[] = openTodoRows.map((row) => ({
    id: row.id,
    seqNum: row.seqNum,
    title: row.title,
    phase: row.phase,
    projectId: row.projectId,
  }));

  const memo: HandoffMemo = {
    version: 1,
    sourceThreadId: sourceThread.id,
    sourceThreadTitle: sourceThread.title,
    sourceThreadHref: conversationAppHref(sourceThread.id),
    teamId: sourceThread.teamId,
    projectId: scopeProjectId,
    goal: deriveGoal(opts.focus, messages, sourceThread.title),
    decisions: extractDecisions(messages),
    keyFiles: extractKeyFiles(messages),
    openTodos,
    verificationStatus: extractVerificationStatus(messages),
    createdAt: now,
  };

  return {
    memo,
    markdown: formatHandoffMemoMarkdown(memo),
  };
}

export function handoffChiefThread(
  deps: ChiefDeps,
  teamId: string,
  input: ChiefHandoffInput,
): ChiefHandoffResult {
  const chiefRow = ensureChief(deps, teamId);
  if (input.tz !== undefined && !isValidTimezone(input.tz)) {
    throw new HttpError(400, 'invalid time zone');
  }
  rememberChiefTimeZone(deps.db, chiefRow, input.tz);
  requireCoordinatorRule(deps, teamId);

  const sourceThread = getChiefThread(deps, input.threadId);
  if (
    sourceThread === undefined ||
    sourceThread.teamId !== teamId ||
    isChiefSideThreadId(sourceThread.id)
  ) {
    throw new HttpError(404, `chief thread ${input.threadId}`);
  }
  requireWritableThread(deps.db, sourceThread);

  if (
    sourceThread.projectId !== null &&
    input.projectId != null &&
    input.projectId !== sourceThread.projectId
  ) {
    throw new HttpError(400, `chief thread ${sourceThread.id} belongs to another project`);
  }
  const effectiveProjectId = sourceThread.projectId ?? input.projectId ?? null;
  const picked = pickedProjectOf(deps.db, teamId, effectiveProjectId);
  if (effectiveProjectId !== null && picked === null) {
    throw new HttpError(400, `project ${effectiveProjectId} not in team`);
  }
  if (picked !== null) requireUnarchivedProject(deps.db, picked.id);

  const now = nowMs();
  const { memo, markdown } = buildThreadHandoffMemo(deps.db, sourceThread, {
    focus: input.focus,
    projectId: effectiveProjectId,
    now,
  });

  const newThreadId = newChiefThreadId(newUuidv7());
  const continuationText =
    input.focus != null && input.focus.trim() !== ''
      ? String(redactPostContent(input.focus.trim()))
      : `Continue from handoff memo ([${sourceThread.title}](${memo.sourceThreadHref})).`;
  const userMessage = {
    id: newRecordId(),
    role: 'user' as const,
    content: continuationText,
    createdAt: now + 1,
    ...(input.clientMessageId !== undefined ? { clientMessageId: input.clientMessageId } : {}),
  };

  deps.db.transaction(() => {
    deps.db
      .update(chiefThread)
      .set({ archivedAt: now, updatedAt: now, activeRun: null })
      .where(eq(chiefThread.id, sourceThread.id))
      .run();

    deps.db
      .insert(chiefThread)
      .values({
        id: newThreadId,
        chiefId: sourceThread.chiefId,
        userId: sourceThread.userId,
        teamId: sourceThread.teamId,
        projectId: sourceThread.projectId,
        title: sourceThread.title,
        createdAt: now,
        updatedAt: now + 1,
        lastTurnAt: null,
        sessionRuntime: sourceThread.sessionRuntime,
        sessionId: '',
        sessionOpenedAt: now,
        pendingSessionResumeAt: null,
        toolDefHashes: chiefToolDefHashes(),
        toolResultHashes: {},
        activeRun: null,
        archivedAt: null,
        modelChoice: sourceThread.modelChoice,
      })
      .run();

    const currentChief = deps.db
      .select({ watches: chief.watches })
      .from(chief)
      .where(eq(chief.id, sourceThread.chiefId))
      .get();
    if (currentChief !== undefined && currentChief.watches.length > 0) {
      const activeWatches = filterActiveWatches(deps.db, currentChief.watches);
      let changed = activeWatches.length !== currentChief.watches.length;
      const updatedWatches = activeWatches.map((watch) => {
        if (watch.threadId !== sourceThread.id) return watch;
        changed = true;
        return { ...watch, threadId: newThreadId, threadTitle: sourceThread.title };
      });
      if (changed) {
        deps.db
          .update(chief)
          .set({ watches: updatedWatches })
          .where(eq(chief.id, sourceThread.chiefId))
          .run();
      }
    }

    deps.db
      .update(session)
      .set({ parentChiefThreadId: newThreadId })
      .where(and(eq(session.teamId, teamId), eq(session.parentChiefThreadId, sourceThread.id)))
      .run();

    deps.db
      .update(schedule)
      .set({ chiefThreadId: newThreadId })
      .where(and(eq(schedule.teamId, teamId), eq(schedule.chiefThreadId, sourceThread.id)))
      .run();

    deps.db
      .insert(chiefMessage)
      .values({
        id: `handoff-memo-${newThreadId}`,
        threadId: newThreadId,
        role: 'system',
        content: { kind: HANDOFF_MEMO_ROW_KIND, memo, markdown },
        projectId: effectiveProjectId,
        createdAt: now,
      })
      .run();

    deps.db
      .insert(chiefMessage)
      .values({
        id: userMessage.id,
        threadId: newThreadId,
        role: 'user',
        content: continuationText,
        projectId: effectiveProjectId,
        origin: 'user',
        sentByAgent: deps.sentByAgent ?? null,
        clientMessageId: input.clientMessageId ?? null,
        createdAt: userMessage.createdAt,
      })
      .run();

    deps.db
      .insert(chiefMessage)
      .values({
        id: `handoff-out-${sourceThread.id}`,
        threadId: sourceThread.id,
        role: 'system',
        content: {
          kind: 'chief_notice',
          provenance: 'system',
          message: `Handed off to continuation thread [${sourceThread.title}](${conversationAppHref(newThreadId)}).`,
        },
        projectId: sourceThread.projectId,
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();

    enqueueChiefStep(deps, newThreadId, {
      prompt: promptWithPickedProject(picked, `${markdown}\n\n${continuationText}`),
      trigger: 'user',
      id: userMessage.id,
      ownerMessageIds: [userMessage.id],
      turnOrigin: 'woken',
      scopeProjectId: picked?.id ?? null,
      createdAt: userMessage.createdAt,
    });
  });

  const createdThread = getChiefThread(deps, newThreadId);
  if (createdThread === undefined) {
    throw new Error('continuation thread missing after handoff');
  }
  const handoff: ChiefHandoffPayload = {
    sourceThreadId: sourceThread.id,
    sourceThreadHref: memo.sourceThreadHref,
    memo,
    markdown,
  };
  return {
    thread: toLiveChiefThreadRecord(deps.db, teamId, createdThread),
    message: userMessage,
    sourceThreadId: handoff.sourceThreadId,
    sourceThreadHref: handoff.sourceThreadHref,
    memo: handoff.memo,
    markdown: handoff.markdown,
    handoff,
  };
}
