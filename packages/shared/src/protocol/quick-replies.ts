import { z } from 'zod';
import { SKILL_INJECTION_CHECK_KIND } from '../contracts/skill-injection-check.js';
import {
  QUICK_REPLY_DESTRUCTIVE_ACTION,
  stripNegatedActions,
} from '../tools/chinese-detection-patterns.js';
import { isChiefReplyId, isChiefStepReplyId } from './chief-reply-ids.js';
import {
  ASK_USER_QUESTION_KIND,
  CHIEF_DIGEST_KIND,
  CHIEF_MODEL_FALLBACK_KIND,
  CHIEF_MODEL_RESTORED_KIND,
  CHIEF_TURN_MACHINE_KIND,
  COMPACTION_ROW_KIND,
  OAR_QUOTA_WAIT_KIND,
  REPORT_ACK_KIND,
  THREAD_MESSAGE_KIND,
  THREAD_REPORT_KIND,
} from './message.js';
import { TOOL_NAMES } from './tool-names.js';

export const QUICK_REPLIES_KIND = 'quick_replies';
export const QUICK_REPLIES_ROW_ID_PREFIX = 'quick-replies-';
export const SUGGEST_REPLIES_TOOL_NAME = TOOL_NAMES.suggestReplies;
export const QUICK_REPLIES_MAX = 3;
export const QUICK_REPLY_MAX_CHARS = 80;

const quickReplySchema = z
  .string()
  .min(1)
  .refine((text) => [...text].length <= QUICK_REPLY_MAX_CHARS && !/[\r\n]/.test(text));

export const quickRepliesContentSchema = z.object({
  kind: z.literal(QUICK_REPLIES_KIND),
  stepId: z.string().min(1),
  replies: z.array(quickReplySchema).min(1).max(QUICK_REPLIES_MAX),
});
export type QuickRepliesContent = z.infer<typeof quickRepliesContentSchema>;

export function quickRepliesRowId(stepId: string): string {
  return `${QUICK_REPLIES_ROW_ID_PREFIX}${stepId}`;
}

const SLOT_PAIRS =
  /(?:(?<![\p{L}\p{N}_])(?:\[[^[\]\n]{1,40}\]|<[^/<>\n][^<>\n]{0,39}>|\{\{?[^{}\n]{1,40}\}?\})|\u3010[^\u3010\u3011\n]{1,40}\u3011)/gu;
const BRACKET_PLACEHOLDER_RE =
  /^(?:待填|填入|填写|输入|请填写|替换|链接|网址|地址|名字|名称|姓名|收件人|路径|文件|文件名|内容|正文|文本|日期|时间|城市|账号|邮箱|手机号|电话|分支|原因|数字|数量|项目名|任务名|参数|密钥|令牌|link|url|name|path|file|filename|text|content|date|time|city|account|email|phone|branch|reason|number|count|project|task|param|key|token|value|id|placeholder|your\s+[\p{L}\p{N}_ -]+|你的[\p{L}\p{N}_ -]+|xx+|[\p{L}])$/iu;
const BARE_X_SLOT = /(?<![\p{L}\p{N}_])x{3,}(?![\p{L}\p{N}_])/iu;

const INLINE_CODE_SPAN = /`[^`\n]+`/g;
const NON_DESTRUCTIVE_COVERAGE_ZH = /(?:测试|用例|单测|逻辑|检查|规则|方案|范围|全)覆盖/g;
const INVESTIGATIVE_ZH =
  /(?:看看|看下|查看|查一下|检查|排查|分析|解释|说明|列出|了解)(?:一下|下)?(?:为什么|为何|怎么|是不是|是否|哪|谁|.*?(?:原因|冲突|记录|历史|问题))[^，。；,.!?]*/g;
const INVESTIGATIVE_EN =
  /\b(?:check|inspect|explain|list|show|view|find|diagnose|investigate|see|review)\b(?:\s+(?:why|how|what|whether|the|this|that|recent|latest|any))?[^,.;!?]*/gi;

function isBracketPlaceholder(slot: string): boolean {
  const open = slot[0];
  if (open === '{') return true;
  if (open === '<') return true;
  const inner = slot.slice(1, -1).trim();
  if (inner === '') return false;
  return BRACKET_PLACEHOLDER_RE.test(inner);
}

function hasFillInSlot(text: string): boolean {
  const unquoted = text.replace(INLINE_CODE_SPAN, ' ');
  if (BARE_X_SLOT.test(unquoted)) return true;
  return (unquoted.match(SLOT_PAIRS) ?? []).some(isBracketPlaceholder);
}

function isIrreversibleReply(text: string): boolean {
  const effective = stripNegatedActions(text)
    .replace(NON_DESTRUCTIVE_COVERAGE_ZH, ' ')
    .replace(INVESTIGATIVE_ZH, ' ')
    .replace(INVESTIGATIVE_EN, ' ');
  return QUICK_REPLY_DESTRUCTIVE_ACTION.test(effective);
}

export type QuickRepliesSanitized =
  { ok: true; replies: string[] } | { ok: false; problem: string };

export function sanitizeQuickReplies(raw: unknown): QuickRepliesSanitized {
  if (!Array.isArray(raw)) return { ok: false, problem: 'replies must be an array of strings' };
  const replies: string[] = [];
  const seen = new Set<string>();
  let droppedLong = 0;
  for (const [index, item] of raw.entries()) {
    if (typeof item !== 'string') {
      return { ok: false, problem: `replies[${index}] is not a string` };
    }
    const preCode = item
      .replace(/\p{Cc}+/gu, ' ')
      .replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/, '')
      .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1');
    if (hasFillInSlot(preCode)) continue;
    const text = preCode
      .replace(/`+/g, '')
      .replace(/(\*\*|__|~~)(?=\S)(.+?)(?<=\S)\1/g, '$2')
      .replace(/(^|[^\p{L}\p{N}_*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\p{L}\p{N}_*])/gu, '$1$2')
      .replace(/\s+/g, ' ')
      .trim();
    if (!/[\p{L}\p{N}]/u.test(text)) continue;
    const length = [...text].length;
    if (length > QUICK_REPLY_MAX_CHARS) {
      droppedLong += 1;
      continue;
    }
    const key = text.toLocaleLowerCase();
    if (seen.has(key) || isIrreversibleReply(text)) continue;
    seen.add(key);
    replies.push(text);
    if (replies.length >= QUICK_REPLIES_MAX) break;
  }
  if (replies.length === 0) {
    return {
      ok: false,
      problem:
        droppedLong > 0
          ? `keep each reply under ${QUICK_REPLY_MAX_CHARS + 1} characters`
          : 'no reply text left after cleaning',
    };
  }
  return { ok: true, replies };
}

export interface QuickRepliesRow {
  id: string;
  role: string;
  content: unknown;
}

function parsedContent(content: unknown): unknown {
  if (typeof content !== 'string') return content;
  if (!content.startsWith('{')) return content;
  try {
    return JSON.parse(content) as unknown;
  } catch {
    return content;
  }
}

function kindOf(content: unknown): unknown {
  const parsed = parsedContent(content);
  return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as { kind?: unknown }).kind
    : undefined;
}

function isPendingQuestion(row: QuickRepliesRow): boolean {
  const parsed = parsedContent(row.content);
  return (
    kindOf(parsed) === ASK_USER_QUESTION_KIND &&
    (parsed as { status?: unknown }).status === 'pending'
  );
}

function hasReplyText(content: unknown): boolean {
  if (typeof content === 'string') return kindOf(content) === undefined && content.trim() !== '';
  if (!Array.isArray(content)) return false;
  return content.some(
    (block) =>
      block !== null &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string' &&
      (block as { text: string }).text.trim() !== '',
  );
}

const SILENT_SYSTEM_KINDS = new Set<unknown>([
  SKILL_INJECTION_CHECK_KIND,
  CHIEF_DIGEST_KIND,
  CHIEF_MODEL_RESTORED_KIND,
  CHIEF_TURN_MACHINE_KIND,
  COMPACTION_ROW_KIND,
  OAR_QUOTA_WAIT_KIND,
  REPORT_ACK_KIND,
  THREAD_MESSAGE_KIND,
  THREAD_REPORT_KIND,
]);

function isSilentSystemRow(row: QuickRepliesRow): boolean {
  if (row.role !== 'system') return false;
  const parsed = parsedContent(row.content);
  const kind = kindOf(parsed);
  if (SILENT_SYSTEM_KINDS.has(kind)) return true;
  if (kind === CHIEF_MODEL_FALLBACK_KIND) {
    return (parsed as { announced?: unknown }).announced !== true;
  }
  return false;
}

function isLaterTurnReply(row: QuickRepliesRow, stepId: string): boolean {
  return (
    row.role === 'assistant' &&
    isChiefReplyId(row.id) &&
    !isChiefStepReplyId(row.id, stepId) &&
    hasReplyText(row.content)
  );
}

export function liveQuickReplies(
  rows: readonly QuickRepliesRow[],
  state: { running: boolean; runningStepId?: string | null },
): string[] {
  const at = rows.findLastIndex(
    (row) =>
      row.role === 'system' &&
      row.id.startsWith(QUICK_REPLIES_ROW_ID_PREFIX) &&
      kindOf(row.content) === QUICK_REPLIES_KIND,
  );
  if (at < 0) return [];
  const content = quickRepliesContentSchema.safeParse(parsedContent(rows[at]?.content));
  if (!content.success) return [];
  if (state.running && state.runningStepId !== content.data.stepId) return [];
  const after = rows.slice(at + 1);
  if (after.some((row) => row.role !== 'assistant' && !isSilentSystemRow(row))) return [];
  if (after.some((row) => isLaterTurnReply(row, content.data.stepId))) return [];
  const turnStart = rows.slice(0, at).findLastIndex((row) => row.role === 'user');
  const turnRows = rows.slice(turnStart + 1);
  if (turnRows.some(isPendingQuestion)) return [];
  const answered = turnRows.some((row) => row.role === 'assistant' && hasReplyText(row.content));
  return answered ? content.data.replies : [];
}
