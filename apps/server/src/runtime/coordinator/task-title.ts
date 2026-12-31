import {
  ATTACHMENT_TOKEN_LINE,
  mentionsAsText,
  PLACEHOLDER_TITLE_FALLBACK,
  renderAttachmentTokensToLabels,
  replyQuoteText,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { chiefMessage, todo } from '../../db/schema.js';
import { getTodo } from '../../runtime/tasks/todo-read.js';
import { upsertChiefMessage } from './coordinator-store.js';
import {
  type CoordinatorMcpDeps,
  resolveCoordinatorUser,
} from './oar-coordinator-mcp-validation.js';
import { safeTaskLink } from './service.js';

const MAX_CJK_TASK_TITLE_CHARS = 20;
const MAX_ASCII_TASK_TITLE_CHARS = 48;
const TITLE_REFINE_TIMEOUT_MS = 15_000;

const CJK_CHAR_RE = /[\u3400-\u9fff\uf900-\ufaff]/u;
const WORD_CHAR_RE = /[\p{Script=Latin}\p{Nd}]/u;
const WORD_CONTINUATION_RE = /[\p{Script=Latin}\p{Nd}._/-]/u;
const TRUNCATED_SUFFIX_RE = /(?:…|\.{3})\s*$/;
const MARKDOWN_LIST_PREFIX_RE = /^(?:#{1,6}\s+|[-*+]\s+|\d+[.)、]\s+)/;
const QUOTE_WRAP_RE = /^[\s"'`「」『』《》“”‘’]+|[\s"'`「」『』《》“”‘’]+$/g;
const TITLE_LABEL_PREFIX_RE = /^(?:任务标题|标题|title)\s*[:：]\s*/i;
const TRAILING_PUNCT_RE = /[。！!？?；;：:，,、.\-–—\s]+$/u;
const TRAILING_PARTICLE_RE = /[的在和与或把被对给从向及并\s]+$/u;

const CONVERSATIONAL_LEAD_IN_RE =
  /^(?:还有(?:一个|个)?问题|另(?:外)?(?:还有)?(?:一个|个)?问题|顺便(?:问|说|提)一下|补充(?:一个|一下)?|再(?:看|修|问)(?:一下|个)|请(?:你)?(?:帮我|帮忙)?|麻烦(?:你)?(?:帮我|帮忙)?|帮我|我想(?:让你)?|能否|能不能|可以(?:帮我)?|试着)\s*[：:，,、]?\s*/u;
const EN_CONVERSATIONAL_LEAD_IN_RE =
  /^(?:one more (?:issue|bug|thing|problem)|another (?:issue|bug|problem)|also|by the way|please(?:\s+help\s+me)?|could you(?:\s+please)?|can you(?:\s+please)?|i want you to|help me)\s*[:,-]?\s*/i;
const TRAILING_DIRECTIVE_RE =
  /[，,。；;！!\s]*(?:这(?:也)?是(?:一个|个)\s*(?:bug|问题)|用\s+[a-z0-9._/\s-]{2,36}\s*(?:去|来)?(?:修|修复|做|处理|实现|排查|看看)?|(?:请)?(?:去|来)?(?:修一下|修复一下|看看|处理一下))[。！!？?.\s]*$/iu;

const GENERIC_TASK_TITLES: readonly string[] = [
  '排查并修复',
  '排查修复',
  '修复问题',
  '排查问题',
  '修复bug',
  '修复 bug',
  '处理任务',
  '处理一下',
  '执行任务',
  '未命名任务',
  'fix bug',
  'fix issue',
  'investigate and fix',
  'investigate',
  'untitled task',
  'new task',
  'task',
];

function charCount(text: string): number {
  return [...text].length;
}

function titleWidthUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    units += CJK_CHAR_RE.test(ch) ? 1 : 0.5;
  }
  return units;
}

function isGenericTaskTitle(title: string): boolean {
  const normalized = title.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return normalized === '' || GENERIC_TASK_TITLES.includes(normalized);
}

function exceedsConciseTitleLimit(title: string): boolean {
  const limit = CJK_CHAR_RE.test(title) ? MAX_CJK_TASK_TITLE_CHARS : MAX_ASCII_TASK_TITLE_CHARS;
  return charCount(title) > limit;
}

function exceedsExplicitTitleLimit(title: string): boolean {
  if (charCount(title) > MAX_ASCII_TASK_TITLE_CHARS) return true;
  if (CJK_CHAR_RE.test(title)) return titleWidthUnits(title) > MAX_CJK_TASK_TITLE_CHARS;
  return false;
}

function hasConversationalLeadIn(text: string): boolean {
  return CONVERSATIONAL_LEAD_IN_RE.test(text) || EN_CONVERSATIONAL_LEAD_IN_RE.test(text);
}

function clipToConciseBudget(text: string): string {
  const cleaned = text.replace(/\s+/g, ' ').trim();
  if (cleaned === '') return '';
  const hasCjk = CJK_CHAR_RE.test(cleaned);
  const limit = hasCjk ? MAX_CJK_TASK_TITLE_CHARS : MAX_ASCII_TASK_TITLE_CHARS;
  const chars = [...cleaned];
  if (chars.length <= limit) return cleaned.replace(TRAILING_PUNCT_RE, '').trim();

  let cut = limit;
  // Avoid cutting a Latin/numeric word in half (e.g. "Sonnet" -> "Sonn")
  if (WORD_CHAR_RE.test(chars[cut - 1] ?? '') && WORD_CHAR_RE.test(chars[cut] ?? '')) {
    let wordStart = cut - 1;
    while (wordStart > 0 && WORD_CONTINUATION_RE.test(chars[wordStart - 1] ?? '')) {
      wordStart -= 1;
    }
    if (wordStart >= 3) {
      cut = wordStart;
    }
  }
  let sliced = chars.slice(0, cut).join('').trim();
  sliced = sliced.replace(TRAILING_PUNCT_RE, '').trim();
  if (hasCjk && charCount(sliced) > 4) {
    sliced = sliced.replace(TRAILING_PARTICLE_RE, '').trim();
  }
  return sliced || chars.slice(0, limit).join('').trim();
}

function firstSubstantiveLine(text: string): string {
  let attachmentFallback = '';
  for (const raw of replyQuoteText(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('```') || line.startsWith('<!--')) continue;
    const token = ATTACHMENT_TOKEN_LINE.exec(line);
    if (token !== null) {
      if (attachmentFallback === '') attachmentFallback = token[1] ?? '';
      continue;
    }
    const rendered = mentionsAsText(renderAttachmentTokensToLabels(line))
      .replace(MARKDOWN_LIST_PREFIX_RE, '')
      .replace(/[*_`~]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (rendered !== '') return rendered;
  }
  return attachmentFallback.trim();
}

function stripNoiseClauses(line: string): string {
  let text = line.trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text
      .replace(CONVERSATIONAL_LEAD_IN_RE, '')
      .replace(EN_CONVERSATIONAL_LEAD_IN_RE, '')
      .trim();
    if (next === text || next === '') break;
    text = next;
  }
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(TRAILING_DIRECTIVE_RE, '').trim();
    if (next === text || next === '') break;
    text = next;
  }
  return text.replace(TRAILING_PUNCT_RE, '').trim();
}

function needsTaskTitleRefinement(title: string | undefined, sourceText?: string): boolean {
  if (title === undefined) return true;
  const trimmed = title.trim();
  if (trimmed === '' || isGenericTaskTitle(trimmed)) return true;
  if (exceedsExplicitTitleLimit(trimmed)) return true;
  if (TRUNCATED_SUFFIX_RE.test(trimmed) && charCount(trimmed) >= 12) return true;
  if (sourceText !== undefined && hasConversationalLeadIn(trimmed) && charCount(trimmed) > 14) {
    return true;
  }
  return false;
}

export function distillConciseTaskTitle(sourceText: string, explicitTitle?: string): string {
  const trimmedExplicit = explicitTitle?.trim() ?? '';
  const useExplicit =
    trimmedExplicit !== '' &&
    !isGenericTaskTitle(trimmedExplicit) &&
    !TRUNCATED_SUFFIX_RE.test(trimmedExplicit) &&
    !hasConversationalLeadIn(trimmedExplicit);
  const rawLine = firstSubstantiveLine(useExplicit ? trimmedExplicit : sourceText);
  const cleaned = stripNoiseClauses(rawLine);
  if (cleaned === '') {
    const fallbackLine = stripNoiseClauses(firstSubstantiveLine(trimmedExplicit));
    return clipToConciseBudget(fallbackLine) || PLACEHOLDER_TITLE_FALLBACK;
  }

  const sentenceClause =
    cleaned
      .split(/[。！？；\n]|(?<=\S)[.!?](?:\s+|$)/u)
      .map((part) => part.trim())
      .find((part) => part.length > 0) ?? cleaned;
  let candidate = stripNoiseClauses(sentenceClause) || cleaned;

  if (exceedsConciseTitleLimit(candidate)) {
    const subClause = candidate
      .split(/[，,、]/u)
      .map((part) => part.trim())
      .find((part) => charCount(part) >= 6);
    if (subClause !== undefined) candidate = subClause;
  }

  if (CJK_CHAR_RE.test(candidate) && exceedsConciseTitleLimit(candidate)) {
    candidate = candidate
      .replace(/已完成并归档的?/gu, '已归档')
      .replace(/没法被|没办法|无法被/gu, '无法')
      .replace(/点击进去/gu, '点击')
      .replace(/的时候/gu, '时')
      .replace(/里面的?/gu, '内')
      .replace(/在(.{1,6})里/gu, '$1')
      .replace(/\s+/g, ' ')
      .trim();
  }

  return clipToConciseBudget(candidate) || PLACEHOLDER_TITLE_FALLBACK;
}

export function planTaskTitle(
  explicitTitle: string | undefined,
  sourceText: string,
): { readonly title: string; readonly needsModelRefine: boolean } {
  if (explicitTitle !== undefined && !needsTaskTitleRefinement(explicitTitle, sourceText)) {
    return { title: explicitTitle.trim(), needsModelRefine: false };
  }
  return {
    title: distillConciseTaskTitle(sourceText, explicitTitle),
    needsModelRefine: true,
  };
}

function normalizeRefinedTaskTitle(
  rawModelOutput: string | null | undefined,
  fallback: string,
): string {
  if (typeof rawModelOutput !== 'string') return fallback;
  const firstLine =
    rawModelOutput
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== '') ?? '';
  if (firstLine === '') return fallback;
  const unwrapped = firstLine
    .replace(TITLE_LABEL_PREFIX_RE, '')
    .replace(QUOTE_WRAP_RE, '')
    .replace(TRAILING_PUNCT_RE, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (unwrapped === '' || isGenericTaskTitle(unwrapped)) return fallback;
  const clipped = clipToConciseBudget(unwrapped);
  return clipped === '' || isGenericTaskTitle(clipped) ? fallback : clipped;
}

function buildTaskTitleRefineInput(sourceText: string): string {
  const excerpt = firstSubstantiveLine(sourceText) || sourceText.trim().slice(0, 600);
  return [
    'Summarize the following task request into one concise task title.',
    'Rules:',
    '- Output ONLY the title text on a single line (no quotes, no prefix, no explanation).',
    "- Match the owner's language.",
    `- Chinese titles MUST be <= ${MAX_CJK_TASK_TITLE_CHARS} characters (English <= 6 words).`,
    '- Name the concrete issue or deliverable (never generic verbs like "排查并修复").',
    '',
    excerpt.slice(0, 600),
  ].join('\n');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function updateDispatchCallMessageTitle(
  deps: CoordinatorMcpDeps,
  messageId: string,
  newTitle: string,
  newLink: string,
): void {
  if (!deps.threadId?.startsWith('chief-')) return;
  const existing = deps.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.id, messageId), eq(chiefMessage.threadId, deps.threadId)))
    .get();
  if (existing === undefined) return;
  if (!isRecord(existing.content) || existing.content.kind !== 'toolcall') return;
  const call = existing.content.call;
  if (!isRecord(call)) return;
  const nextCall: Record<string, unknown> = {
    ...call,
    ...(isRecord(call.arguments) ? { arguments: { ...call.arguments, title: newTitle } } : {}),
    ...(isRecord(call.result)
      ? { result: { ...call.result, title: newTitle, link: newLink } }
      : {}),
  };
  const stored = upsertChiefMessage(deps.db, {
    id: existing.id,
    threadId: existing.threadId,
    projectId: existing.projectId,
    role: existing.role,
    content: { ...existing.content, call: nextCall },
    createdAt: existing.createdAt,
  });
  deps.convHub?.publishMessage(deps.threadId, stored);
}

export function scheduleAsyncTaskTitleRefine(
  deps: CoordinatorMcpDeps,
  args: {
    readonly todoId: string;
    readonly initialTitle: string;
    readonly sourceText: string;
    readonly dispatchMessageId?: string | undefined;
  },
): void {
  const refine = deps.refineTaskTitle;
  if (refine === undefined) return;
  const requestText = buildTaskTitleRefineInput(args.sourceText);
  void (async () => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let raw: string | null = null;
    try {
      raw = await Promise.race([
        refine(requestText, { timeoutMs: TITLE_REFINE_TIMEOUT_MS, signal: controller.signal }),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => {
            controller.abort();
            resolve(null);
          }, TITLE_REFINE_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      deps.logger?.warn?.(
        { event: 'dispatch_task_title_refine_failed', todoId: args.todoId, error },
        'failed to refine dispatch_task title via Coordinator model',
      );
      return;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      controller.abort();
    }

    const refined = normalizeRefinedTaskTitle(raw, args.initialTitle);
    if (refined === args.initialTitle) return;

    const current = deps.db
      .select({ id: todo.id, teamId: todo.teamId, title: todo.title, v: todo.v })
      .from(todo)
      .where(eq(todo.id, args.todoId))
      .get();
    if (
      current === undefined ||
      current.teamId !== deps.teamId ||
      current.title !== args.initialTitle
    ) {
      return;
    }

    const result = deps.db
      .update(todo)
      .set({ title: refined, v: current.v + 1 })
      .where(and(eq(todo.id, current.id), eq(todo.title, args.initialTitle)))
      .run();
    if (result.changes === 0) return;

    const resolvedUser = resolveCoordinatorUser(deps);
    const updatedTodo = getTodo({ db: deps.db, user: resolvedUser }, current.id);
    if (updatedTodo !== null) {
      deps.hub?.publishTodoDoc(deps.teamId, updatedTodo);
      if (args.dispatchMessageId !== undefined) {
        updateDispatchCallMessageTitle(
          deps,
          args.dispatchMessageId,
          updatedTodo.title,
          safeTaskLink(updatedTodo),
        );
      }
    }
  })().catch(() => {});
}
