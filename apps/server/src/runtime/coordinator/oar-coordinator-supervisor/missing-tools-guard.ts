import { type StepFailureCode, TOOL_NAMES } from '@cairn/shared';
import { inArray } from 'drizzle-orm';
import type { Db } from '../../../db/client.js';
import { todo } from '../../../db/schema.js';

export interface MissingCoordinatorToolsMatch {
  readonly kind: 'missing_tool_disclosure' | 'fabricated_todo_link' | 'unbacked_dispatch_claim';
  readonly detail: string;
}

const CAIRN_TOOL_NAME_PATTERN = Object.values(TOOL_NAMES)
  .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

const CAIRN_TOOL_TOKEN_RE = new RegExp(
  `(?:\\\`?(?:${CAIRN_TOOL_NAME_PATTERN})\\\`?|Cairn\\s*(?:tools?|工具))`,
  'i',
);

const MISSING_TOOL_ZH_BEFORE_RE = new RegExp(
  `(?:没有|无|缺少|找不到|无法(?:调用|使用|访问)|未提供|不存在|不可用)[^。！？\\n]{0,24}${CAIRN_TOOL_TOKEN_RE.source}`,
  'i',
);

const MISSING_TOOL_ZH_AFTER_RE = new RegExp(
  `${CAIRN_TOOL_TOKEN_RE.source}[^。！？\\n]{0,24}(?:不可用|不存在|未提供|无法(?:调用|使用|访问)|缺失|没有)`,
  'i',
);

const MISSING_TOOL_EN_BEFORE_RE = new RegExp(
  `(?:don't|do not|doesn't|does not|cannot|can't)\\s+(?:have|see|access|call|use|find)[^.!?\\n]{0,36}${CAIRN_TOOL_TOKEN_RE.source}|\\b(?:no|without|missing|unavailable)\\b[^.!?\\n]{0,24}${CAIRN_TOOL_TOKEN_RE.source}`,
  'i',
);

const MISSING_TOOL_EN_AFTER_RE = new RegExp(
  `${CAIRN_TOOL_TOKEN_RE.source}[^.!?\\n]{0,32}(?:is not available|isn't available|not available|unavailable|does not exist|doesn't exist|is missing|not present)`,
  'i',
);

const EMPTY_TODO_LINK_RE = /\]\(todo:\s*\)/i;
const NON_EMPTY_TODO_LINK_RE = /\]\(todo:([^)\s]+)\)/gi;

const USER_DISPATCH_REQUEST_RE =
  /\b(?:dispatch|delegate|assign|spawn|start)\b.{0,32}\b(?:task|worker|job)\b|(?:派发|分配|创建|新建|启动|开一个).{0,12}(?:任务|worker)/i;

const ASSISTANT_DISPATCH_CLAIM_RE =
  /(?:已派发|已经派发|任务已派发|已为你派发|已创建任务|任务已创建|已提交给\s*worker)|\b(?:i(?:'ve| have)\s+dispatched|dispatched\s+(?:the|a)\s+task|task\s+has\s+been\s+dispatched)\b/i;

export function extractReferencedTodoIds(text: string): {
  readonly hasEmpty: boolean;
  readonly ids: readonly string[];
} {
  const hasEmpty = EMPTY_TODO_LINK_RE.test(text);
  const ids = new Set<string>();
  for (const match of text.matchAll(NON_EMPTY_TODO_LINK_RE)) {
    const id = match[1]?.trim();
    if (id !== undefined && id !== '') ids.add(id);
  }
  return { hasEmpty, ids: [...ids] };
}

export function detectMissingCoordinatorToolsReply(input: {
  readonly assistantText: string;
  readonly userPrompt: string;
  readonly invokedToolCount: number;
  readonly existingTodoIds?: ReadonlySet<string>;
}): MissingCoordinatorToolsMatch | null {
  if (input.invokedToolCount > 0) return null;
  const text = input.assistantText.trim();
  if (text === '') return null;

  if (
    MISSING_TOOL_ZH_BEFORE_RE.test(text) ||
    MISSING_TOOL_ZH_AFTER_RE.test(text) ||
    MISSING_TOOL_EN_BEFORE_RE.test(text) ||
    MISSING_TOOL_EN_AFTER_RE.test(text)
  ) {
    return {
      kind: 'missing_tool_disclosure',
      detail: 'the model reported that Cairn tools are unavailable in this session',
    };
  }

  const refs = extractReferencedTodoIds(text);
  if (refs.hasEmpty) {
    return {
      kind: 'fabricated_todo_link',
      detail: 'the model emitted an empty todo link without calling any Cairn tool',
    };
  }
  if (input.existingTodoIds !== undefined) {
    const phantom = refs.ids.find((id) => !input.existingTodoIds?.has(id));
    if (phantom !== undefined) {
      return {
        kind: 'fabricated_todo_link',
        detail: `the model referenced nonexistent task todo:${phantom} without calling any Cairn tool`,
      };
    }
  }

  if (
    refs.ids.length === 0 &&
    USER_DISPATCH_REQUEST_RE.test(input.userPrompt) &&
    ASSISTANT_DISPATCH_CLAIM_RE.test(text)
  ) {
    return {
      kind: 'unbacked_dispatch_claim',
      detail: 'the model claimed a task was dispatched without calling dispatch_task',
    };
  }

  return null;
}

export function checkMissingCoordinatorToolsTurn(
  db: Db,
  input: {
    readonly assistantText: string;
    readonly userPrompt: string;
    readonly invokedToolCount: number;
    readonly provider: string;
    readonly model?: string | undefined;
  },
): {
  readonly error: string;
  readonly failureCode: StepFailureCode;
  readonly match: MissingCoordinatorToolsMatch;
} | null {
  if (input.invokedToolCount > 0 || input.assistantText.trim() === '') return null;
  const refs = extractReferencedTodoIds(input.assistantText);
  let existingTodoIds: Set<string> | undefined;
  if (refs.ids.length > 0) {
    const rows = db
      .select({ id: todo.id })
      .from(todo)
      .where(inArray(todo.id, [...refs.ids]))
      .all();
    existingTodoIds = new Set(rows.map((row) => row.id));
  }
  const match = detectMissingCoordinatorToolsReply({
    assistantText: input.assistantText,
    userPrompt: input.userPrompt,
    invokedToolCount: input.invokedToolCount,
    ...(existingTodoIds !== undefined ? { existingTodoIds } : {}),
  });
  if (match === null) return null;
  return {
    failureCode: 'model_unavailable',
    match,
    error: `Coordinator model ${!input.model ? input.provider : input.model.includes('/') ? input.model : `${input.provider}/${input.model}`} cannot see Cairn tools (${match.detail}). Switch to another model to continue.`,
  };
}
