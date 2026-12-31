import { z } from 'zod';
import { SKILL_INJECTION_CHECK_KIND } from '../contracts/skill-injection-check.js';
import { IRREVERSIBLE_ACTION, stripNegatedActions } from '../tools/chinese-detection-patterns.js';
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

const TEMPLATE_SLOT_PAIRS =
  /(?<![A-Za-z0-9_])(?:<[^/<>\n][^<>\n]{0,39}>|\{\{?[^{}\n]{1,40}\}?\})/gu;
const BRACKET_SLOT_PAIRS =
  /(?<![A-Za-z0-9_])(?:\[([^[\]\n]{1,40})\]|\u3010([^\u3010\u3011\n]{1,40})\u3011)/gu;
const PLACEHOLDER_BRACKET_INNER =
  /^(?:x{2,}|\.{2,}|…+|tbd|todo|placeholder|link|url|name|title|path|file|filename|date|time|number|amount|text|content|reason|email|phone|city|user|repo|branch|id|value|(?:your|insert|enter|fill|my)[\s_-]+[a-z0-9_-]+|链接|网址|地址|名字|名称|姓名|项目名|文件名|路径|日期|时间|数字|金额|内容|原因|邮箱|手机号|账号|城市|待填|待定|占位|(?:填写|输入|这里填|你的|某个|具体)[\p{L}\p{N}_\s-]+)$/iu;
const BARE_X_SLOT = /(?<![\p{L}\p{N}_])x{3,}(?![\p{L}\p{N}_])/iu;

const INLINE_CODE_SPAN = /`[^`\n]+`/g;
const NON_DESTRUCTIVE_COVERAGE_ZH = /(?:测试|用例|单测|逻辑|检查|规则|方案|范围|全)覆盖/g;
const INVESTIGATIVE_ZH =
  /(?:看看|看下|查看|查一下|检查|排查|分析|解释|说明|列出|了解)(?:一下|下)?(?:为什么|为何|怎么|是不是|是否|哪|谁|.*?(?:原因|冲突|记录|历史|问题))[^，。；,.!?]*/g;
const INVESTIGATIVE_EN =
  /\b(?:check|inspect|explain|list|show|view|find|diagnose|investigate|see|review)\b(?:\s+(?:why|how|what|whether|the|this|that|recent|latest|any))?[^,.;!?]*/gi;
const GUARDED_MERGE_CLOSE_ZH =
  /(?:(?:开启|打开|启用)自动合并|(?:等|待|在|先|帮忙)?(?:CI|检查|测试|验证|评审|审批|审核|确认|绿灯|绿了|通过|没问题|无误)[^，。；,.!?]{0,16}(?:再|后|时|就)?(?:自动)?(?:合并|关闭)|(?:合并|关闭)前先[^，。；,.!?]*)/gi;
const GUARDED_MERGE_CLOSE_EN =
  /\b(?:(?:enable|turn\s+on)\s+auto[- ]?merge|auto[- ]?merge|(?:merge|close)\b[^,.;!?]{0,40}\b(?:once|after|when|if)\b[^,.;!?]{0,40}\b(?:ci|checks?|tests?|green|pass(?:es|ed)?|approv(?:al|ed)|review(?:ed)?|verif(?:y|ied)|confirm(?:ed)?)\b|(?:once|after|when|if)\b[^,.;!?]{0,40}\b(?:ci|checks?|tests?|green|pass(?:es|ed)?|approv(?:al|ed)|review(?:ed)?|verif(?:y|ied)|confirm(?:ed)?)\b[^,.;!?]{0,20}\b(?:merge|close)\b)/gi;

function hasFillInSlot(text: string): boolean {
  const unquoted = text.replace(INLINE_CODE_SPAN, ' ');
  if (BARE_X_SLOT.test(unquoted)) return true;
  if (TEMPLATE_SLOT_PAIRS.test(unquoted)) {
    TEMPLATE_SLOT_PAIRS.lastIndex = 0;
    return true;
  }
  TEMPLATE_SLOT_PAIRS.lastIndex = 0;
  for (const match of unquoted.matchAll(BRACKET_SLOT_PAIRS)) {
    const inner = (match[1] ?? match[2] ?? '').trim();
    if (PLACEHOLDER_BRACKET_INNER.test(inner)) return true;
  }
  return false;
}

function isIrreversibleReply(text: string): boolean {
  const effective = stripNegatedActions(text)
    .replace(NON_DESTRUCTIVE_COVERAGE_ZH, ' ')
    .replace(INVESTIGATIVE_ZH, ' ')
    .replace(INVESTIGATIVE_EN, ' ')
    .replace(GUARDED_MERGE_CLOSE_ZH, ' ')
    .replace(GUARDED_MERGE_CLOSE_EN, ' ');
  return IRREVERSIBLE_ACTION.test(effective);
}

export type QuickRepliesSanitized =
  { ok: true; replies: string[] } | { ok: false; problem: string };

export function sanitizeQuickReplies(raw: unknown): QuickRepliesSanitized {
  if (!Array.isArray(raw)) return { ok: false, problem: 'replies must be an array of strings' };
  const replies: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (replies.length >= QUICK_REPLIES_MAX) break;
    if (typeof item !== 'string') continue;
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
    if ([...text].length > QUICK_REPLY_MAX_CHARS) continue;
    const key = text.toLocaleLowerCase();
    if (seen.has(key) || isIrreversibleReply(text)) continue;
    seen.add(key);
    replies.push(text);
  }
  if (replies.length === 0) return { ok: false, problem: 'no reply text left after cleaning' };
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
