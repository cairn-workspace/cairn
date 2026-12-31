import {
  ASK_USER_QUESTION_KIND,
  AUTOMATIC_RETRY_ROW_KIND,
  BUILD_FAILURE_ROW_KIND,
  CHIEF_BACKGROUND_THREAD_ID_PREFIX,
  CHIEF_DIGEST_THREAD_ID_PREFIX,
  CHIEF_MEMORY_THREAD_ID_PREFIX,
  CHIEF_THREAD_ID_PREFIX,
  CHIEF_TURN_ERROR_KIND,
  COMPACTION_BOUNDARY_ROW_KIND,
  chiefTurnErrorContentSchema,
  type LinkedRun,
  modelCallRowSchema,
  orchestrationSourceRef,
  parseOrchestrationSourceRef,
  type RunPromptMeta,
  type RunTrace,
  type RunTraceItem,
  runTracePath,
  systemRowOf,
  TURN_ERROR_ID_PREFIX,
} from '@cairn/shared';
import { and, asc, desc, eq, notLike, or, type SQL, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build, chiefMessage, chiefThread, session, todo } from '../../db/schema.js';
import { type TeamBuild, type TeamThread, teamThread } from './run-target.js';
import {
  firstStringField,
  type PlainObject,
  parseToolCallBlock,
  plainObject,
} from './run-timeline.js';
import {
  capRunValue,
  extractQuestionsText,
  normalizeToolName,
  parseJsonObject,
  sha256OfParts,
  textOfContent,
} from './run-timeline-shared.js';

export type Row = { id: string; role: string; content: unknown; createdAt: number };

export const CHIEF_ERROR_PREFIX = TURN_ERROR_ID_PREFIX;
const PREVIEW_BUDGET_CHARS = 128 * 1024;

export const VISIBLE_THREAD = and(
  notLike(chiefThread.id, `${CHIEF_DIGEST_THREAD_ID_PREFIX}%`),
  notLike(chiefThread.id, `${CHIEF_MEMORY_THREAD_ID_PREFIX}%`),
  notLike(chiefThread.id, `${CHIEF_BACKGROUND_THREAD_ID_PREFIX}%`),
) as SQL;

export function withPreviewBudget(items: RunTraceItem[]): RunTraceItem[] {
  let used = 0;
  return items.map((item) => {
    if (item.kind !== 'tool') return item;
    const argumentsSize = JSON.stringify(item.arguments ?? null).length;
    const size = argumentsSize + JSON.stringify(item.result ?? null).length;
    if (used + size <= PREVIEW_BUDGET_CHARS) {
      used += size;
      return item;
    }
    if (used + argumentsSize <= PREVIEW_BUDGET_CHARS) {
      used += argumentsSize;
      return { ...item, result: null, truncated: true };
    }
    used = PREVIEW_BUDGET_CHARS;
    return { ...item, arguments: null, result: null, truncated: true };
  });
}

function payloadOf(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function wrapperArguments(call: Record<string, unknown>): unknown {
  const raw = typeof call.result === 'string' ? call.result : '';
  const section =
    raw === ''
      ? undefined
      : /^入参\s*\n([\s\S]*?)(?:\n[^\n]*(?:出参|输出|结果)[^\n]*(?:\n|$)|$)/.exec(raw)?.[1];
  if (section === undefined) return call.arguments ?? null;
  try {
    return JSON.parse(section.trim()) as unknown;
  } catch {
    return null;
  }
}

function isRelayWrapper(call: Record<string, unknown>): boolean {
  return (
    /^使用\s+mcp__acp_/.test(String(call.name ?? '')) ||
    /^入参\s*\n/.test(String(call.result ?? ''))
  );
}

function containsCall(
  wrapper: { startedAt: number | null; endedAt: number | null },
  candidate: Record<string, unknown>,
): boolean {
  if (
    wrapper.startedAt === null ||
    wrapper.endedAt === null ||
    typeof candidate.startedAt !== 'number' ||
    typeof candidate.endedAt !== 'number'
  )
    return true;
  return candidate.startedAt >= wrapper.startedAt && candidate.endedAt <= wrapper.endedAt;
}

export function relayCalls(rows: readonly Row[]): Set<string> {
  const direct = rows.flatMap((row) => {
    const call = parseToolCallBlock(row.content);
    return call !== null && !isRelayWrapper(call)
      ? [{ id: row.id, tool: normalizeToolName(call.name), call }]
      : [];
  });
  const wrappers = rows.flatMap((row) => {
    const call = parseToolCallBlock(row.content);
    if (call === null || !isRelayWrapper(call)) return [];
    return [
      {
        id: row.id,
        tool: normalizeToolName(call.name),
        args: wrapperArguments(call),
        startedAt: typeof call.startedAt === 'number' ? call.startedAt : null,
        endedAt: typeof call.endedAt === 'number' ? call.endedAt : null,
      },
    ];
  });
  const paired = wrappers.flatMap((wrapper) => {
    const matches = direct.filter(
      (candidate) =>
        candidate.tool === wrapper.tool &&
        containsCall(wrapper, candidate.call) &&
        payloadOf(candidate.call.arguments) === payloadOf(wrapper.args),
    );
    return matches.length === 1 ? [{ wrapper, direct: matches[0]?.id }] : [];
  });
  return new Set(
    paired
      .filter(
        (item) =>
          paired.filter((other) => other.direct === item.direct).length === 1 &&
          paired.filter((other) => other.wrapper.id === item.wrapper.id).length === 1,
      )
      .map((item) => item.wrapper.id),
  );
}

export function toolItem(row: Row, cap: boolean): RunTraceItem | null {
  const call = parseToolCallBlock(row.content);
  if (call === null || /^(?:工具执行完成|搜索工具信息)$/.test(normalizeToolName(call.name)))
    return null;
  const args = capRunValue(call.arguments, cap);
  const result = capRunValue(call.result, cap);
  return {
    kind: 'tool',
    id: row.id,
    at: typeof call.startedAt === 'number' ? call.startedAt : row.createdAt,
    name: normalizeToolName(call.name),
    arguments: args.value,
    result: result.value,
    isError: call.isError === true,
    endedAt: typeof call.endedAt === 'number' ? call.endedAt : null,
    truncated: args.cut || result.cut,
  };
}

export function assistantItems(row: Row, cap: boolean): RunTraceItem[] {
  const tool = toolItem(row, cap);
  if (tool !== null) return [tool];
  const model = modelCallRowSchema.safeParse(row.content);
  if (model.success) {
    const { kind: _kind, ...fields } = model.data;
    return [{ kind: 'model', id: row.id, at: row.createdAt, ...fields }];
  }
  if (!Array.isArray(row.content)) {
    const text = textOfContent(row.content);
    return text === '' ? [] : [{ kind: 'reply', id: row.id, at: row.createdAt, text }];
  }
  const blocks = row.content as { type?: unknown; text?: unknown; thinking?: unknown }[];
  return blocks.flatMap((block, index): RunTraceItem[] => {
    const id = blocks.length === 1 ? row.id : `${row.id}#${index}`;
    if (
      block?.type === 'thinking' &&
      typeof block.thinking === 'string' &&
      block.thinking.trim() !== ''
    )
      return [{ kind: 'thinking', id, at: row.createdAt, text: block.thinking.trim() }];
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')
      return [{ kind: 'reply', id, at: row.createdAt, text: block.text.trim() }];
    return [];
  });
}

export function metaOf(
  items: readonly RunTraceItem[],
  promptParts: readonly (string | null | undefined)[],
  extra: Partial<RunPromptMeta> = {},
): RunPromptMeta {
  const toolItems = items.filter(
    (item): item is Extract<RunTraceItem, { kind: 'tool' }> => item.kind === 'tool',
  );
  const promptChars = promptParts.reduce((sum, part) => sum + Array.from(part ?? '').length, 0);
  return {
    promptSha256: sha256OfParts(promptParts),
    toolNames: [...new Set(toolItems.map((item) => item.name))].sort(),
    toolCount: toolItems.length,
    truncatedItemCount: toolItems.filter((item) => item.truncated).length,
    ...(promptChars > 0 ? { promptChars } : {}),
    ...extra,
  };
}

export function coordinatorTodoFilter(thread: TeamThread): SQL {
  const sourceRef =
    thread.id.startsWith(CHIEF_THREAD_ID_PREFIX) && thread.chiefId !== null
      ? orchestrationSourceRef(thread.id)
      : null;
  return sourceRef === null
    ? eq(todo.sourceBuildId, thread.chiefId)
    : (or(eq(todo.sourceRef, sourceRef), eq(todo.sourceBuildId, thread.chiefId)) as SQL);
}

export function parentThreadOfTodo(
  db: Db,
  teamId: string,
  task: { sourceRef: string | null; sourceBuildId: string | null },
): TeamThread | undefined {
  const parsed = task.sourceRef === null ? null : parseOrchestrationSourceRef(task.sourceRef);
  if (parsed !== null) return teamThread(db, parsed.threadId, teamId);
  if (task.sourceBuildId === null) return undefined;
  const threadId = db
    .select({ id: chiefThread.id })
    .from(chiefThread)
    .where(and(eq(chiefThread.chiefId, task.sourceBuildId), eq(chiefThread.teamId, teamId)))
    .orderBy(desc(chiefThread.updatedAt))
    .get()?.id;
  return threadId === undefined ? undefined : teamThread(db, threadId, teamId);
}

export function linkedRunsForSession(
  db: Db,
  teamId: string,
  task: { sourceRef: string | null; sourceBuildId: string | null } | undefined,
): LinkedRun[] {
  const parent = task === undefined ? undefined : parentThreadOfTodo(db, teamId, task);
  return parent === undefined
    ? []
    : [
        {
          kind: 'coordinator',
          id: parent.id,
          runPath: runTracePath(parent.id),
          relation: 'parent',
          threadId: parent.id,
          title: parent.title,
        },
      ];
}

export function linkedRunsForCoordinator(db: Db, teamId: string, thread: TeamThread): LinkedRun[] {
  const tasks = db
    .select({
      id: todo.id,
      title: todo.title,
      seqNum: todo.seqNum,
      latestBuildId: todo.latestBuildId,
    })
    .from(todo)
    .where(and(eq(todo.teamId, teamId), coordinatorTodoFilter(thread)))
    .orderBy(desc(todo.seqNum))
    .all();
  const links: LinkedRun[] = [];
  const seen = new Set<string>();
  for (const task of tasks) {
    const id = task.latestBuildId;
    if (id === null || seen.has(id)) continue;
    const worker = db
      .select({ id: session.id })
      .from(session)
      .where(and(eq(session.id, id), eq(session.teamId, teamId), eq(session.kind, 'worker')))
      .get();
    const legacyBuild =
      worker === undefined
        ? db
            .select({ id: build.id })
            .from(build)
            .innerJoin(todo, eq(todo.id, build.todoId))
            .where(and(eq(build.id, id), eq(todo.teamId, teamId)))
            .get()
        : undefined;
    if (worker === undefined && legacyBuild === undefined) continue;
    seen.add(id);
    links.push({
      kind: 'task',
      id,
      runPath: runTracePath(id),
      relation: 'spawned',
      todoId: task.id,
      threadId: thread.id,
      title: `#${task.seqNum} ${task.title}`,
    });
  }
  return links;
}

export function linkedRunsForBuild(db: Db, teamId: string, owner: TeamBuild): LinkedRun[] {
  const candidates = db
    .select({
      id: chiefMessage.id,
      threadId: chiefMessage.threadId,
      threadTitle: chiefThread.title,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefMessage.threadId))
    .where(
      and(
        eq(chiefThread.teamId, teamId),
        VISIBLE_THREAD,
        eq(chiefMessage.role, 'assistant'),
        sql`json_valid(${chiefMessage.content}) and json_extract(${chiefMessage.content}, '$.kind') = 'toolcall'`,
        sql`(instr(${chiefMessage.content}, ${owner.id}) > 0 or instr(${chiefMessage.content}, ${owner.todoId}) > 0)`,
      ),
    )
    .orderBy(asc(chiefMessage.createdAt))
    .all();
  const links: LinkedRun[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const call = parseToolCallBlock(candidate.content);
    if (call === null || normalizeToolName(call.name) !== 'create_todo') continue;
    const res = parseJsonObject(call.result);
    if (res === null) continue;
    if (res.buildId !== owner.id && res.id !== owner.todoId) continue;

    if (seen.has(candidate.threadId)) continue;
    seen.add(candidate.threadId);
    links.push({
      kind: 'coordinator',
      id: candidate.threadId,
      runPath: runTracePath(candidate.threadId),
      relation: 'parent',
      threadId: candidate.threadId,
      title: candidate.threadTitle,
    });
  }
  return links;
}

export function failureOf(items: readonly RunTraceItem[]): RunTrace['failure'] {
  const errorAt = items.findLastIndex((i) => i.kind === 'error');
  if (errorAt === -1) return null;
  const error = items[errorAt];
  const tool = items.slice(0, errorAt).findLast((i) => i.kind === 'tool' && i.isError);
  return { text: error?.kind === 'error' ? error.text : '', itemId: tool?.id ?? null };
}

export function systemItem(row: Row): RunTraceItem | null {
  const parsed = systemRowOf(row.content);
  if (parsed?.kind === BUILD_FAILURE_ROW_KIND) {
    const reason = parsed.reason.trim();
    return reason === '' ? null : { kind: 'error', id: row.id, at: row.createdAt, text: reason };
  }
  if (parsed?.kind === AUTOMATIC_RETRY_ROW_KIND) {
    const detail = parsed.priorError ? `: ${parsed.priorError}` : '';
    return {
      kind: 'note',
      id: row.id,
      at: row.createdAt,
      text: `automatic retry ${parsed.attempt}${detail}`,
    };
  }
  if (parsed?.kind === COMPACTION_BOUNDARY_ROW_KIND) {
    return {
      kind: 'compaction',
      id: row.id,
      at: row.createdAt,
      trigger: parsed.trigger ?? null,
      preTokens: parsed.preTokens ?? null,
    };
  }
  const content = parseJsonObject(row.content);
  if (content?.kind === CHIEF_TURN_ERROR_KIND) {
    const parsedError = chiefTurnErrorContentSchema.safeParse(content);
    const text = parsedError.success ? parsedError.data.message.trim() : '';
    return text === '' ? null : { kind: 'error', id: row.id, at: row.createdAt, text };
  }
  const text = textOfContent(row.content);
  return text === '' || text.startsWith('{')
    ? null
    : { kind: 'note', id: row.id, at: row.createdAt, text };
}

export function nestedText(value: unknown, depth = 0): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (depth >= 3) return null;
  if (Array.isArray(value)) {
    const parts = value.map((item) => nestedText(item, depth + 1)).filter((item) => item !== null);
    return parts.length === 0 ? null : parts.join('');
  }
  const object = plainObject(value);
  if (object === null) return null;
  for (const key of [
    'text',
    'markdown',
    'content',
    'message',
    'delta',
    'thinking',
    'input',
    'output',
    'result',
    'reason',
  ]) {
    if (object[key] === undefined) continue;
    const text = nestedText(object[key], depth + 1);
    if (text !== null && text !== '') return text;
  }
  return null;
}

export function fieldText(payload: PlainObject, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = payload[key];
    if (value === undefined) continue;
    const text = nestedText(value);
    if (text !== null && text !== '') return text;
  }
  return null;
}

export function statusTextOf(payload: PlainObject): string {
  const direct = firstStringField(payload, ['outcome', 'state', 'status', 'decision']);
  if (direct !== null) return direct;
  const result = plainObject(payload.result);
  return result === null ? 'ok' : (firstStringField(result, ['kind', 'status', 'outcome']) ?? 'ok');
}

export function askUserQuestionItem(row: Row): RunTraceItem | null {
  const content = parseJsonObject(row.content);
  if (content === null || content.kind !== ASK_USER_QUESTION_KIND) return null;
  const text = extractQuestionsText(content.questions);
  return {
    kind: 'note',
    id: row.id,
    at: row.createdAt,
    text: text === '' ? 'Question' : text,
    noteKind: 'question',
    requestId: firstStringField(content, ['requestId']),
    status: firstStringField(content, ['status']),
    ...(content.answers === undefined ? {} : { answers: content.answers }),
  };
}
