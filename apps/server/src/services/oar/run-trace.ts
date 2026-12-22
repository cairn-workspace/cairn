import { classifyOarFailureClass } from '@cairn/oar-runtime';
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
  imPlatformOfTranscriptRow,
  inputRepeatFilter,
  type LinkedRun,
  modelCallRowSchema,
  orchestrationSourceRef,
  parseOrchestrationSourceRef,
  type RunListPage,
  type RunListRow,
  type RunPromptMeta,
  type RunStatus,
  type RunTrace,
  type RunTraceItem,
  type RunUsage,
  runTracePath,
  type StreamRecord,
  systemInputSourceOf,
  systemRowOf,
} from '@cairn/shared';
import { and, asc, desc, eq, lt, notLike, or, type SQL, sql } from 'drizzle-orm';
import type { AnySQLiteColumn } from 'drizzle-orm/sqlite-core';
import type { Db } from '../../db/client.js';
import {
  build,
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  message,
  project,
  session,
  todo,
  tokenUsage,
} from '../../db/schema.js';
import { classifyBuildCause } from '../../lib/build-cause.js';
import { HttpError } from '../../lib/errors.js';
import { CHIEF_STOP_ROW_ID_PREFIX } from '../coordinator/coordinator-turns.js';
import { type OarSessionStreamMetadata, OarStreamStore } from './oar-stream-store.js';
import { formatSessionStalledReason } from './oar-stream-tail-cache.js';
import {
  resolveRunTarget,
  type TeamBuild,
  type TeamSession,
  type TeamThread,
  teamThread,
} from './run-target.js';
import {
  firstNumberField,
  firstStringField,
  type PlainObject,
  parseToolCallBlock,
  plainObject,
  streamsDirOf,
  toolIsErrorFromPayload,
} from './run-timeline.js';
import {
  assertVisibleRunTarget,
  capRunValue,
  extractQuestionsText,
  extractRecordUsage,
  firstLineOf,
  normalizeToolName,
  parseJsonObject,
  previewText,
  redactedFirstLine,
  redactValue,
  sha256OfParts,
  sumRunUsage,
  textOfContent,
  toolArgumentsOfPayload,
  toolNameOfPayload,
  toolOutputOfPayload,
} from './run-timeline-shared.js';

type Row = { id: string; role: string; content: unknown; createdAt: number };

const CHIEF_ERROR_PREFIX = 'chief-err-';
const PREVIEW_BUDGET_CHARS = 128 * 1024;

function withPreviewBudget(items: RunTraceItem[]): RunTraceItem[] {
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

function relayCalls(rows: readonly Row[]): Set<string> {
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

function toolItem(row: Row, cap: boolean): RunTraceItem | null {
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

function assistantItems(row: Row, cap: boolean): RunTraceItem[] {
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

function metaOf(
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

function coordinatorTodoFilter(thread: TeamThread): SQL {
  const sourceRef =
    thread.id.startsWith(CHIEF_THREAD_ID_PREFIX) && thread.chiefId !== null
      ? orchestrationSourceRef(thread.id)
      : null;
  return sourceRef === null
    ? eq(todo.sourceBuildId, thread.chiefId)
    : (or(eq(todo.sourceRef, sourceRef), eq(todo.sourceBuildId, thread.chiefId)) as SQL);
}

function parentThreadOfTodo(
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

function linkedRunsForSession(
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

function linkedRunsForCoordinator(db: Db, teamId: string, thread: TeamThread): LinkedRun[] {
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

function linkedRunsForBuild(db: Db, teamId: string, owner: TeamBuild): LinkedRun[] {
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
    // Turn ids lived in the dropped `step` table; the dispatching thread still identifies the parent.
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

function failureOf(items: readonly RunTraceItem[]): RunTrace['failure'] {
  const errorAt = items.findLastIndex((i) => i.kind === 'error');
  if (errorAt === -1) return null;
  const error = items[errorAt];
  const tool = items.slice(0, errorAt).findLast((i) => i.kind === 'tool' && i.isError);
  return { text: error?.kind === 'error' ? error.text : '', itemId: tool?.id ?? null };
}

function systemItem(row: Row): RunTraceItem | null {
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

function nestedText(value: unknown, depth = 0): string | null {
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

function fieldText(payload: PlainObject, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = payload[key];
    if (value === undefined) continue;
    const text = nestedText(value);
    if (text !== null && text !== '') return text;
  }
  return null;
}

function statusTextOf(payload: PlainObject): string {
  const direct = firstStringField(payload, ['outcome', 'state', 'status', 'decision']);
  if (direct !== null) return direct;
  const result = plainObject(payload.result);
  return result === null ? 'ok' : (firstStringField(result, ['kind', 'status', 'outcome']) ?? 'ok');
}

interface StreamTrace {
  items: RunTraceItem[];
  usage: RunUsage;
  models: string[];
  lastOutcome: string | null;
  lastErrorText: string | null;
  lastStallText: string | null;
  ownerStopped: boolean;
}

/**
 * Map durable OAR stream records into the shared trace shape. The same mapping
 * serves worker JSONL (daemon-mapped runtime events) and projected Coordinator
 * records, which share the record kinds but not every payload spelling.
 */
function streamTraceOf(records: readonly StreamRecord[], cap: boolean): StreamTrace {
  const items: RunTraceItem[] = [];
  const models = new Set<string>();
  const cumulative = new Map<number, RunUsage>();
  const perCall: RunUsage[] = [];
  const openTools = new Map<string, number>();
  let contextTokens: number | null = null;
  let contextWindow: number | null = null;
  let lastOutcome: string | null = null;
  let lastErrorText: string | null = null;
  let lastStallText: string | null = null;
  let ownerStopped = false;
  let sawPrompt = false;
  const repeatsShownInput = inputRepeatFilter();
  let lastTextKind: 'reply' | 'thinking' | null = null;

  const push = (item: RunTraceItem): void => {
    items.push(item);
    lastTextKind = item.kind === 'reply' || item.kind === 'thinking' ? item.kind : null;
  };
  const pushText = (kind: 'reply' | 'thinking', id: string, at: number, text: string): void => {
    const value = text.trim() === '' ? '' : text;
    if (value === '') return;
    const last = items.at(-1);
    if (lastTextKind === kind && last !== undefined && last.kind === kind) {
      last.text = `${last.text}${value}`;
      return;
    }
    push({ kind, id, at, text: value });
  };

  for (const record of records) {
    const payload = plainObject(record.payload) ?? {};
    const id = `${record.sessionId}:${record.globalSeq}`;
    const model = firstStringField(payload, ['model', 'modelId', 'model_id']);
    if (model !== null) models.add(model);
    switch (record.kind) {
      case 'user': {
        lastStallText = null;
        if (repeatsShownInput(payload)) break;
        const text = fieldText(payload, ['input', 'text', 'message', 'content', 'prompt']);
        if (text === null) break;
        const trimmed = text.trim();
        if (trimmed === '') break;
        const systemSource = systemInputSourceOf(payload);
        if (systemSource !== null) {
          push({
            kind: 'note',
            id,
            at: record.at,
            text: trimmed,
            noteKind: 'system',
            systemSource,
          });
          break;
        }
        if (!sawPrompt) {
          sawPrompt = true;
          push({ kind: 'prompt', id, at: record.at, text: trimmed });
        } else {
          push({ kind: 'user', id, at: record.at, text: trimmed });
        }
        break;
      }
      case 'assistant': {
        const text = fieldText(payload, ['text', 'delta', 'markdown', 'content', 'message']);
        if (text !== null) pushText('reply', id, record.at, text);
        break;
      }
      case 'thinking': {
        const text = fieldText(payload, ['thinking', 'text', 'content', 'delta']);
        if (text !== null) pushText('thinking', id, record.at, text);
        break;
      }
      case 'tool': {
        const callId = firstStringField(payload, ['callId', 'call_id', 'id']) ?? id;
        const name = toolNameOfPayload(payload);
        const stage = firstStringField(payload, ['stage']);
        const output = toolOutputOfPayload(payload);
        const isError = toolIsErrorFromPayload(payload);
        const endedAt =
          firstNumberField(payload, ['endedAt', 'ended_at', 'finishedAt', 'finished_at']) ??
          record.at;
        const startedAt = firstNumberField(payload, ['startedAt', 'started_at']) ?? record.at;
        const ended =
          stage === 'ended' ||
          payload.result === 'ok' ||
          payload.result === 'failed' ||
          (stage === null && output !== null);
        const openIndex = openTools.get(callId);
        if (!ended && openIndex === undefined) {
          const args = capRunValue(toolArgumentsOfPayload(payload), cap);
          openTools.set(callId, items.length);
          push({
            kind: 'tool',
            id: `${id}:tool:${callId}`,
            at: startedAt,
            name,
            arguments: args.value,
            result: null,
            isError: false,
            endedAt: null,
            truncated: args.cut,
          });
          break;
        }
        if (openIndex !== undefined) {
          const item = items[openIndex];
          if (item?.kind !== 'tool') break;
          if (!ended) {
            // `input` / `input_delta` / `progress` refine the call while it stays open.
            const args = capRunValue(toolArgumentsOfPayload(payload), cap);
            if (args.value !== null) item.arguments = args.value;
            item.truncated = item.truncated || args.cut;
            lastTextKind = null;
            break;
          }
          const args = capRunValue(toolArgumentsOfPayload(payload), cap);
          const result = capRunValue(output, cap);
          if (args.value !== null) item.arguments = args.value;
          if (output !== null) item.result = result.value;
          item.name = name === 'tool' ? item.name : name;
          item.isError = isError;
          item.endedAt = endedAt;
          item.truncated = item.truncated || args.cut || result.cut;
          openTools.delete(callId);
          lastTextKind = null;
          break;
        }
        const args = capRunValue(toolArgumentsOfPayload(payload), cap);
        const result = capRunValue(output, cap);
        push({
          kind: 'tool',
          id: `${id}:tool:${callId}`,
          at: startedAt,
          name,
          arguments: args.value,
          result: result.value,
          isError,
          endedAt,
          truncated: args.cut || result.cut,
        });
        break;
      }
      case 'question': {
        const questionText = extractQuestionsText(payload.questions);
        const text =
          (questionText === '' ? null : questionText) ??
          fieldText(payload, ['text', 'question', 'message', 'prompt']) ??
          'Question';
        push({
          kind: 'note',
          id,
          at: record.at,
          text,
          noteKind: 'question',
          requestId: firstStringField(payload, ['requestId', 'request_id', 'id']),
          status: firstStringField(payload, ['status', 'state']),
          ...(payload.answers === undefined ? {} : { answers: payload.answers }),
        });
        break;
      }
      case 'approval': {
        push({
          kind: 'note',
          id,
          at: record.at,
          text: fieldText(payload, ['text', 'action', 'command', 'message']) ?? 'Approval',
          noteKind: 'approval',
          requestId: firstStringField(payload, ['requestId', 'request_id', 'id']),
          action: firstStringField(payload, ['action', 'operation', 'command', 'name']),
          decision: firstStringField(payload, ['decision', 'choice', 'resolution']),
          status: firstStringField(payload, ['status', 'state']),
        });
        break;
      }
      case 'error': {
        const failure = firstStringField(payload, ['failure']);
        const reason = firstStringField(payload, ['reason', 'message', 'error', 'text']);
        const errorModel = firstStringField(payload, ['model']);
        if (errorModel !== null) models.add(errorModel);
        const eventName = firstStringField(payload, ['event']);
        const codeNum = firstNumberField(payload, ['code']);
        const codeStr = firstStringField(payload, ['code']);
        const codeLabel = codeNum !== null ? String(codeNum) : codeStr;
        const effectiveFailure = classifyOarFailureClass({
          failure,
          reason,
          event: eventName,
          code: codeLabel,
        });
        const detail =
          reason ??
          (eventName !== null && codeLabel !== null
            ? `${eventName} (code ${codeLabel})`
            : (eventName ?? codeLabel ?? 'session failed'));
        const text = detail.startsWith(`${effectiveFailure}:`)
          ? detail
          : `${effectiveFailure}: ${detail}`;
        lastErrorText = text;
        push({ kind: 'error', id, at: record.at, text });
        break;
      }
      case 'usage': {
        const usage = extractRecordUsage(record);
        if (usage.model !== null) models.add(usage.model);
        if (usage.cumulative !== null) cumulative.set(record.runEpoch, usage.cumulative);
        if (usage.perCall !== null) perCall.push(usage.perCall);
        if (usage.contextTokens !== null)
          contextTokens = Math.max(contextTokens ?? 0, usage.contextTokens);
        if (usage.contextWindow !== null)
          contextWindow = Math.max(contextWindow ?? 0, usage.contextWindow);
        if (usage.perCall !== null || (usage.model !== null && usage.cumulative === null)) {
          push({
            kind: 'model',
            id,
            at: record.at,
            model: usage.model,
            usage: usage.perCall,
            startedAt: firstNumberField(payload, ['startedAt', 'started_at']) ?? record.at,
            endedAt: firstNumberField(payload, ['endedAt', 'ended_at']),
          });
        }
        break;
      }
      case 'lifecycle': {
        const event = firstStringField(payload, ['event', 'state', 'status']) ?? 'lifecycle';
        if (event === 'model') {
          const name = firstStringField(payload, ['model']);
          if (name !== null) models.add(name);
          break;
        }
        if (event === 'turn_aborted' && firstStringField(payload, ['reason']) === 'owner_abort') {
          ownerStopped = true;
          push({ kind: 'stopped', id, at: record.at });
          break;
        }
        if (event === 'session_stalled') {
          const reason = formatSessionStalledReason(payload);
          lastStallText = `session_stalled: ${reason}`;
          push({
            kind: 'step',
            id,
            at: record.at,
            stepKind: event,
            status: reason,
          });
          break;
        }
        if (event === 'turn_ended') {
          lastOutcome = firstStringField(payload, ['outcome', 'status', 'state']);
          if (lastOutcome === 'completed') {
            lastStallText = null;
          }
          if (lastOutcome === 'aborted') {
            push({ kind: 'stopped', id, at: record.at });
          } else {
            push({
              kind: 'step',
              id,
              at: record.at,
              stepKind: event,
              status: statusTextOf(payload),
            });
          }
          break;
        }
        if (event === 'append_system_prompt_unsupported') {
          const reason = firstStringField(payload, ['reason']);
          push({
            kind: 'note',
            id,
            at: record.at,
            text:
              reason === null
                ? 'appendSystemPrompt unsupported by the runtime'
                : `appendSystemPrompt unsupported: ${reason}`,
          });
          break;
        }
        push({
          kind: 'step',
          id,
          at: record.at,
          stepKind: event,
          status: statusTextOf(payload),
        });
        break;
      }
      case 'raw': {
        const frameType = firstStringField(payload, ['frameType', 'type']) ?? 'raw';
        const preview = capRunValue(`raw ${frameType}: ${previewText(payload)}`, cap);
        push({
          kind: 'note',
          id,
          at: record.at,
          text: String(preview.value ?? ''),
          noteKind: 'raw',
          recordKind: frameType,
        });
        break;
      }
      case 'checkpoint':
        break;
    }
  }

  const usage = sumRunUsage([...cumulative.values(), ...perCall]);
  return {
    items,
    usage: {
      ...usage,
      ...(contextTokens === null ? {} : { contextTokens }),
      ...(contextWindow === null ? {} : { contextWindow }),
    },
    models: [...models],
    lastOutcome,
    lastErrorText,
    lastStallText,
    ownerStopped,
  };
}

function isQuotaFailure(text: string | null, outcome: string | null): boolean {
  if (outcome !== null && /(rate.?limit|quota)/i.test(outcome)) return true;
  if (text === null) return false;
  return classifyBuildCause({ errorMessage: text, prNumber: null, ageMs: 1 }) === 'quota';
}

function sessionRunStatus(
  owner: TeamSession,
  stream: Pick<StreamTrace, 'lastOutcome' | 'lastErrorText' | 'ownerStopped'>,
): RunStatus {
  const { lastOutcome: outcome, lastErrorText: errorText } = stream;
  if (owner.status === 'failed' && stream.ownerStopped) return 'stopped';
  const quota = isQuotaFailure(errorText, outcome);
  if (owner.status === 'failed') return quota ? 'quota' : 'failed';
  if (owner.status === 'completed') return 'done';
  if (owner.status === 'warm_idle') return outcome === 'aborted' ? 'stopped' : 'done';
  if (owner.status === 'disposed') return outcome === 'aborted' ? 'stopped' : 'done';
  if (owner.status === 'opening' || owner.status === 'active') {
    return outcome === 'aborted' ? 'stopped' : 'running';
  }
  return 'running';
}

function sessionErrorText(db: Db, sessionId: string): string | null {
  const row = db
    .select({ errorMessage: build.errorMessage, failureDetail: build.failureDetail })
    .from(build)
    .where(eq(build.id, sessionId))
    .get();
  const message = row?.errorMessage?.trim() ?? '';
  if (message !== '') return message;
  const detail = row?.failureDetail;
  return detail === null || detail === undefined ? null : previewText(detail);
}

export interface RunTraceEnvironment {
  streamsDir?: string;
}

function readSessionStream(
  db: Db,
  sessionId: string,
  env: RunTraceEnvironment | undefined,
): { records: StreamRecord[]; metadata: OarSessionStreamMetadata | null } {
  try {
    const store = new OarStreamStore({
      db,
      streamsDir: env?.streamsDir ?? streamsDirOf(),
    });
    return { records: store.readAll(sessionId), metadata: store.readSessionMetadata(sessionId) };
  } catch {
    // A missing, partial or unreadable JSONL must still yield the DB facts.
    return { records: [], metadata: null };
  }
}

function sessionsTrace(
  db: Db,
  teamId: string,
  owner: TeamSession,
  cap: boolean,
  env: RunTraceEnvironment | undefined,
): RunTrace {
  const { records, metadata } = readSessionStream(db, owner.id, env);
  const stream = streamTraceOf(records, cap);
  const task = db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, teamId), eq(todo.latestBuildId, owner.id)))
    .orderBy(desc(todo.phaseAt), desc(todo.id))
    .get();
  const parent = task === undefined ? undefined : parentThreadOfTodo(db, teamId, task);
  const status = sessionRunStatus(owner, stream);
  const terminal = status !== 'running';
  const finishedAt = terminal ? (owner.closedAt ?? records.at(-1)?.at ?? owner.updatedAt) : null;
  const items = stream.items;
  const hadStreamPrompt = items.some((item) => item.kind === 'prompt');
  const fallbackPrompt = metadata?.prompt ?? task?.spec ?? null;
  if (!hadStreamPrompt && fallbackPrompt !== null && fallbackPrompt.trim() !== '') {
    items.unshift({
      kind: 'prompt',
      id: `${owner.id}:dispatch-prompt`,
      at: owner.createdAt,
      text: fallbackPrompt.trim(),
    });
  }
  if (status === 'failed' || status === 'quota') {
    if (!items.some((item) => item.kind === 'error')) {
      const text =
        stream.lastErrorText ??
        sessionErrorText(db, owner.id) ??
        stream.lastStallText ??
        (status === 'quota' ? 'quota: quota exhausted' : 'runtime_exited: session failed');
      items.push({
        kind: 'error',
        id: `${owner.id}:session-error`,
        at: finishedAt ?? owner.updatedAt,
        text,
      });
    }
  }
  const promptItems = items
    .filter((item): item is Extract<RunTraceItem, { kind: 'prompt' }> => item.kind === 'prompt')
    .map((item) => item.text);
  const promptParts =
    promptItems.length > 0 ? promptItems : fallbackPrompt === null ? [] : [fallbackPrompt];
  const promptSource = hadStreamPrompt
    ? ('stream' as const)
    : metadata?.prompt !== undefined
      ? ('dispatch' as const)
      : task?.spec !== undefined && task.spec !== ''
        ? ('todo' as const)
        : undefined;
  const finalItems = cap ? withPreviewBudget(items) : items;
  const title = task === undefined ? null : `#${task.seqNum} ${task.title}`;
  const failure =
    status === 'failed' || status === 'quota'
      ? (failureOf(finalItems) ?? {
          text:
            stream.lastErrorText ??
            stream.lastStallText ??
            (status === 'quota' ? 'quota: quota exhausted' : 'runtime_exited: session failed'),
          itemId: null,
        })
      : null;
  const traceModels = [...stream.models];
  const dispatchedModel = metadata?.model?.trim() ?? '';
  if (dispatchedModel !== '' && !traceModels.includes(dispatchedModel)) {
    traceModels.push(dispatchedModel);
  }
  const fallbackTitle = promptParts[0] === undefined ? '' : firstLineOf(promptParts[0]);
  return {
    kind: owner.kind === 'worker' ? 'task' : 'coordinator',
    id: owner.id,
    runPath: runTracePath(owner.id),
    title: title ?? (fallbackTitle !== '' ? fallbackTitle : owner.id),
    threadId: parent?.id ?? null,
    todoId: task?.id ?? null,
    status,
    quiet: false,
    startedAt: owner.createdAt,
    finishedAt,
    runEpoch: records.reduce((max, record) => Math.max(max, record.runEpoch), owner.runEpoch),
    models: traceModels,
    usage: stream.usage,
    failure,
    promptMeta: metaOf(finalItems, promptParts, {
      ...(promptSource === undefined ? {} : { promptSource }),
      ...(metadata?.appendSystemPrompt === undefined
        ? {}
        : { appendSystemPrompt: metadata.appendSystemPrompt }),
      ...(metadata?.projectInstructions === undefined
        ? {}
        : { projectInstructions: metadata.projectInstructions }),
      runEpoch: records.reduce((max, record) => Math.max(max, record.runEpoch), owner.runEpoch),
      recordCount: records.length,
    }),
    linkedRuns: linkedRunsForSession(db, teamId, task),
    items: finalItems,
  };
}

function askUserQuestionItem(row: Row): RunTraceItem | null {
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

function coordinatorTrace(db: Db, teamId: string, thread: TeamThread, cap: boolean): RunTrace {
  const rows = db
    .select({
      id: chiefMessage.id,
      role: chiefMessage.role,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, thread.id))
    .orderBy(asc(chiefMessage.createdAt), asc(sql`rowid`))
    .all();
  const items: RunTraceItem[] = [];
  for (const row of rows) {
    if (row.role === 'user') {
      const text = textOfContent(row.content);
      if (text === '') continue;
      const channel = imPlatformOfTranscriptRow(row.id);
      const isFirst = !items.some((item) => item.kind === 'user' || item.kind === 'prompt');
      items.push({
        kind: isFirst ? 'prompt' : 'user',
        id: row.id,
        at: row.createdAt,
        text,
        ...(channel === null ? {} : { channel }),
      });
      continue;
    }
    if (row.role === 'system') {
      const item = systemItem(row);
      if (item !== null) items.push(item);
      continue;
    }
    const question = askUserQuestionItem(row);
    if (question !== null) {
      items.push(question);
      continue;
    }
    items.push(...assistantItems(row, cap));
  }
  items.sort((a, b) => a.at - b.at);
  const usageRows = db
    .select({
      model: chiefTurnUsage.model,
      input: chiefTurnUsage.input,
      output: chiefTurnUsage.output,
      cacheRead: chiefTurnUsage.cacheRead,
      cacheWrite: chiefTurnUsage.cacheWrite,
      contextTokens: chiefTurnUsage.contextTokens,
      contextWindow: chiefTurnUsage.contextWindow,
    })
    .from(chiefTurnUsage)
    .where(eq(chiefTurnUsage.threadId, thread.id))
    .all();
  const last = rows.at(-1);
  const lastError = items.findLast((item) => item.kind === 'error');
  let status: RunStatus = thread.activeRun !== null ? 'running' : 'done';
  if (thread.activeRun === null && last !== undefined) {
    if (last.id.startsWith(CHIEF_ERROR_PREFIX)) {
      const errorText = lastError?.kind === 'error' ? lastError.text : null;
      status = isQuotaFailure(errorText, null) ? 'quota' : 'failed';
    } else if (last.id.startsWith(CHIEF_STOP_ROW_ID_PREFIX)) {
      status = 'stopped';
    }
  }
  const finishedAt = status === 'running' ? null : thread.updatedAt;
  const finalItems = cap ? withPreviewBudget(items) : items;
  const promptItems = finalItems
    .filter((item): item is Extract<RunTraceItem, { kind: 'prompt' }> => item.kind === 'prompt')
    .map((item) => item.text);
  return {
    kind: 'coordinator',
    id: thread.id,
    runPath: runTracePath(thread.id),
    title: thread.title,
    threadId: thread.id,
    todoId: null,
    status,
    quiet: false,
    startedAt: rows[0]?.createdAt ?? thread.createdAt,
    finishedAt,
    runEpoch: 1,
    models: [
      ...new Set([
        ...usageRows.map((row) => row.model),
        ...finalItems.flatMap((item) =>
          item.kind === 'model' && item.model !== null ? [item.model] : [],
        ),
      ]),
    ],
    usage: sumRunUsage(
      usageRows.map((row) => ({
        input: row.input,
        output: row.output,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        ...(row.contextTokens === null ? {} : { contextTokens: row.contextTokens }),
        ...(row.contextWindow === null ? {} : { contextWindow: row.contextWindow }),
      })),
    ),
    failure: status === 'failed' || status === 'quota' ? failureOf(finalItems) : null,
    promptMeta: metaOf(finalItems, promptItems, {
      promptSource: 'thread',
      runEpoch: 1,
      recordCount: rows.length,
    }),
    linkedRuns: linkedRunsForCoordinator(db, teamId, thread),
    items: finalItems,
  };
}

function buildTrace(db: Db, teamId: string, owner: TeamBuild, capResults: boolean): RunTrace {
  const rows = db
    .select({
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
    })
    .from(message)
    .where(eq(message.conversationId, owner.id))
    .orderBy(asc(message.createdAt), asc(sql`rowid`))
    .all();
  const relays = relayCalls(rows);
  const items: RunTraceItem[] = [];
  const toolIds = new Map<string, string>();
  for (const m of rows) {
    if (relays.has(m.id)) continue;
    const content = m.content as { kind?: string; call?: { id?: string } } | null;
    if (content?.kind === 'toolcall' && typeof content.call?.id === 'string')
      toolIds.set(content.call.id, m.id);
  }
  for (const m of rows) {
    if (relays.has(m.id)) continue;
    if (m.role === 'user') {
      items.push({
        kind: 'user',
        id: m.id,
        at: m.createdAt,
        text: textOfContent(m.content),
      });
      continue;
    }
    if (m.role === 'system') {
      const item = systemItem(m);
      if (item !== null) items.push(item);
      continue;
    }
    const projected = assistantItems(m, capResults);
    const content = m.content as { call?: { parent?: string } } | null;
    const parentId = content?.call?.parent ? toolIds.get(content.call.parent) : undefined;
    if (parentId && projected[0]?.kind === 'tool') projected[0].parentId = parentId;
    items.push(...projected);
  }
  if (owner.errorMessage !== null && owner.errorMessage.trim() !== '')
    items.push({
      kind: 'error',
      id: `build-error-${owner.id}`,
      at: owner.createdAt,
      text: owner.errorMessage,
    });
  items.sort((a, b) => a.at - b.at);
  const usage = db
    .select({
      model: tokenUsage.model,
      input: tokenUsage.input,
      output: tokenUsage.output,
      cacheRead: tokenUsage.cacheRead,
      cacheWrite: tokenUsage.cacheWrite,
    })
    .from(tokenUsage)
    .where(eq(tokenUsage.buildId, owner.id))
    .all();
  const status = buildStatus(owner);
  const finalItems = capResults ? withPreviewBudget(items) : items;
  const promptItems = items
    .filter((i): i is Extract<RunTraceItem, { kind: 'prompt' }> => i.kind === 'prompt')
    .map((i) => i.text);
  return {
    kind: 'task',
    id: owner.id,
    runPath: runTracePath(owner.id),
    title: `#${owner.seqNum} ${owner.title}`,
    threadId: null,
    todoId: owner.todoId,
    status,
    quiet: false,
    startedAt: owner.createdAt,
    finishedAt: null,
    models: [
      ...new Set([
        ...usage.map((u) => u.model),
        ...items.flatMap((i) => (i.kind === 'model' && i.model ? [i.model] : [])),
      ]),
    ],
    usage: sumRunUsage(usage),
    failure: failureOf(items),
    promptMeta: metaOf(finalItems, promptItems),
    linkedRuns: linkedRunsForBuild(db, teamId, owner),
    items: finalItems,
  };
}

export function readRunTrace(
  db: Db,
  teamId: string,
  id: string,
  full: boolean,
  env?: RunTraceEnvironment,
): RunTrace {
  const target = resolveRunTarget(db, teamId, id);
  assertVisibleRunTarget(target, id);
  const trace =
    target.kind === 'thread'
      ? coordinatorTrace(db, teamId, target.thread, !full)
      : target.kind === 'turn'
        ? {
            ...coordinatorTrace(db, teamId, target.thread, !full),
            id: target.stepId,
            runPath: runTracePath(target.stepId),
          }
        : target.kind === 'session'
          ? sessionsTrace(db, teamId, target.session, !full, env)
          : target.kind === 'build'
            ? buildTrace(db, teamId, target.build, !full)
            : null;
  if (trace === null) throw new HttpError(404, `run ${id}`);
  return redactValue(trace);
}

export interface RunListQuery {
  thread?: string | undefined;
  todo?: string | undefined;
  limit: number;
  before?: string | undefined;
  problems: boolean;
  includeCounts?: boolean | undefined;
}

type Cursor = { at: number; id: string };

const VISIBLE_THREAD = and(
  notLike(chiefThread.id, `${CHIEF_DIGEST_THREAD_ID_PREFIX}%`),
  notLike(chiefThread.id, `${CHIEF_MEMORY_THREAD_ID_PREFIX}%`),
  notLike(chiefThread.id, `${CHIEF_BACKGROUND_THREAD_ID_PREFIX}%`),
) as SQL;

function olderThan(at: AnySQLiteColumn, id: AnySQLiteColumn, cursor: Cursor): SQL {
  return or(lt(at, cursor.at), and(eq(at, cursor.at), lt(id, cursor.id))) as SQL;
}

function parseCursor(value: string): Cursor {
  const match = /^(\d+):(.+)$/.exec(value);
  if (match === null) throw new HttpError(400, `cursor ${value}`);
  return { at: Number(match[1]), id: match[2] ?? '' };
}

function buildStatus(owner: { stop: unknown; errorMessage: string | null }): RunStatus {
  if (owner.stop !== null) return 'stopped';
  if ((owner.errorMessage ?? '') !== '') return 'failed';
  return 'done';
}

type TaskRow = {
  id: string;
  at: number;
  stop: unknown;
  errorMessage: string | null;
  title: string;
  source: string;
};

function taskRowOf(db: Db, row: TaskRow): RunListRow {
  const toolCount =
    db
      .select({ n: sql<number>`count(*)` })
      .from(message)
      .where(
        and(
          eq(message.conversationId, row.id),
          sql`json_valid(${message.content}) and json_extract(${message.content}, '$.kind') = 'toolcall'`,
        ),
      )
      .get()?.n ?? 0;
  return {
    id: row.id,
    kind: 'task',
    runPath: runTracePath(row.id),
    threadId: null,
    at: row.at,
    status: buildStatus(row),
    quiet: false,
    firstLine: firstLineOf(row.title),
    woke: false,
    source: row.source,
    toolCount,
    durationMs: null,
  };
}

function selectTaskRows(db: Db, where: SQL, limit: number): RunListRow[] {
  return db
    .select({
      id: build.id,
      at: build.createdAt,
      stop: build.stop,
      errorMessage: build.errorMessage,
      title: todo.title,
      source: project.name,
    })
    .from(build)
    .innerJoin(todo, eq(todo.id, build.todoId))
    .innerJoin(project, eq(project.id, todo.projectId))
    .where(where)
    .orderBy(desc(build.createdAt), desc(build.id))
    .limit(limit)
    .all()
    .map((row) => taskRowOf(db, row));
}

function taskRows(
  db: Db,
  teamId: string,
  query: RunListQuery,
  cursor: Cursor | null,
): RunListRow[] {
  const conditions: SQL[] = [
    eq(todo.teamId, teamId),
    ...(query.todo === undefined ? [] : [eq(todo.id, query.todo)]),
  ];
  if (query.problems)
    conditions.push(
      sql`(${build.stop} is not null or (${build.errorMessage} is not null and ${build.errorMessage} <> ''))`,
    );
  if (cursor !== null) conditions.push(olderThan(build.createdAt, build.id, cursor));
  return selectTaskRows(db, and(...conditions) as SQL, query.limit + 1);
}

type WorkerListing = {
  owner: TeamSession;
  taskId: string | null;
  taskTitle: string | null;
  taskSeqNum: number | null;
  sourceRef: string | null;
  sourceBuildId: string | null;
  projectName: string | null;
};

type ThreadListing = {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  activeRun: unknown;
  projectName: string | null;
};

function workerListings(
  db: Db,
  teamId: string,
  query: RunListQuery,
  cursor: Cursor | null,
): WorkerListing[] {
  const thread = query.thread === undefined ? undefined : teamThread(db, query.thread, teamId);
  if (thread === undefined && query.thread !== undefined) return [];
  const conditions: SQL[] = [eq(session.teamId, teamId)];
  if (query.todo !== undefined) conditions.push(eq(todo.id, query.todo));
  if (thread !== undefined) conditions.push(coordinatorTodoFilter(thread));
  if (cursor !== null) conditions.push(olderThan(session.createdAt, session.id, cursor));
  const rows = db
    .select({
      owner: session,
      taskId: todo.id,
      taskTitle: todo.title,
      taskSeqNum: todo.seqNum,
      sourceRef: todo.sourceRef,
      sourceBuildId: todo.sourceBuildId,
      projectName: project.name,
    })
    .from(session)
    .leftJoin(todo, and(eq(todo.latestBuildId, session.id), eq(todo.teamId, teamId)))
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(and(...conditions))
    .orderBy(desc(session.createdAt), desc(session.id))
    .all();
  const seen = new Set<string>();
  const listings: WorkerListing[] = [];
  for (const row of rows) {
    if (seen.has(row.owner.id)) continue;
    seen.add(row.owner.id);
    listings.push({
      owner: row.owner,
      taskId: row.taskId ?? null,
      taskTitle: row.taskTitle ?? null,
      taskSeqNum: row.taskSeqNum ?? null,
      sourceRef: row.sourceRef ?? null,
      sourceBuildId: row.sourceBuildId ?? null,
      projectName: row.projectName ?? null,
    });
  }
  return listings;
}

function threadListings(
  db: Db,
  teamId: string,
  query: RunListQuery,
  cursor: Cursor | null,
): ThreadListing[] {
  if (query.todo !== undefined) return [];
  const conditions: SQL[] = [
    eq(chiefThread.teamId, teamId),
    sql`${chiefThread.archivedAt} is null`,
    VISIBLE_THREAD,
    ...(query.thread === undefined ? [] : [eq(chiefThread.id, query.thread)]),
  ];
  if (cursor !== null) conditions.push(olderThan(chiefThread.createdAt, chiefThread.id, cursor));
  return db
    .select({
      id: chiefThread.id,
      title: chiefThread.title,
      createdAt: chiefThread.createdAt,
      updatedAt: chiefThread.updatedAt,
      activeRun: chiefThread.activeRun,
      projectName: project.name,
    })
    .from(chiefThread)
    .leftJoin(project, eq(project.id, chiefThread.projectId))
    .where(and(...conditions))
    .orderBy(desc(chiefThread.createdAt), desc(chiefThread.id))
    .all()
    .map((row) => ({
      id: row.id,
      title: row.title,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      activeRun: row.activeRun,
      projectName: row.projectName ?? null,
    }));
}

function cheapSessionStatus(owner: TeamSession): RunStatus {
  if (owner.status === 'failed') return 'failed';
  if (owner.status === 'completed' || owner.status === 'warm_idle' || owner.status === 'disposed')
    return 'done';
  return 'running';
}

function listingParentThread(
  db: Db,
  teamId: string,
  listing: WorkerListing,
): TeamThread | undefined {
  return listing.sourceRef === null && listing.sourceBuildId === null
    ? undefined
    : parentThreadOfTodo(db, teamId, {
        sourceRef: listing.sourceRef,
        sourceBuildId: listing.sourceBuildId,
      });
}

function resolveWorkerStatus(
  db: Db,
  cache: Map<string, StreamRecord[]>,
  owner: TeamSession,
  env: RunTraceEnvironment | undefined,
): RunStatus {
  const cheap = cheapSessionStatus(owner);
  if (cheap !== 'failed') return cheap;
  const stream = streamTraceOf(recordsOf(db, cache, owner.id, env), false);
  return sessionRunStatus(owner, stream);
}

function isProblemStatus(status: RunStatus): boolean {
  return status === 'failed' || status === 'stopped' || status === 'quota';
}

function cheapWorkerListRow(
  db: Db,
  teamId: string,
  listing: WorkerListing,
  status: RunStatus,
): RunListRow {
  const parent = listingParentThread(db, teamId, listing);
  const terminal = status !== 'running';
  return {
    id: listing.owner.id,
    kind: listing.owner.kind === 'worker' ? 'task' : 'coordinator',
    runPath: runTracePath(listing.owner.id),
    threadId: parent?.id ?? null,
    at: listing.owner.createdAt,
    status,
    quiet: false,
    firstLine:
      listing.taskTitle === null || listing.taskTitle === ''
        ? listing.owner.id
        : redactedFirstLine(listing.taskTitle),
    woke: false,
    source: listing.projectName,
    toolCount: 0,
    durationMs: terminal
      ? Math.max(0, (listing.owner.closedAt ?? listing.owner.updatedAt) - listing.owner.createdAt)
      : null,
  };
}

function workerListRow(
  db: Db,
  teamId: string,
  listing: WorkerListing,
  status: RunStatus,
  records: readonly StreamRecord[],
): RunListRow {
  const stream = streamTraceOf(records, true);
  const parent = listingParentThread(db, teamId, listing);
  const prompt = stream.items.find((item) => item.kind === 'prompt');
  const firstPrompt =
    prompt !== undefined && prompt.kind === 'prompt' ? firstLineOf(prompt.text) : '';
  const terminal = status !== 'running';
  const lastAt = records.at(-1)?.at;
  return {
    id: listing.owner.id,
    kind: listing.owner.kind === 'worker' ? 'task' : 'coordinator',
    runPath: runTracePath(listing.owner.id),
    threadId: parent?.id ?? null,
    at: listing.owner.createdAt,
    status,
    quiet: false,
    firstLine:
      listing.taskTitle !== null && listing.taskTitle !== ''
        ? redactedFirstLine(listing.taskTitle)
        : firstPrompt !== ''
          ? firstPrompt
          : listing.owner.id,
    woke: false,
    source: listing.projectName,
    toolCount: stream.items.filter((item) => item.kind === 'tool').length,
    models: stream.models,
    durationMs: terminal
      ? Math.max(
          0,
          (listing.owner.closedAt ?? lastAt ?? listing.owner.updatedAt) - listing.owner.createdAt,
        )
      : null,
  };
}

function threadStatusOf(db: Db, thread: ThreadListing): RunStatus {
  if (thread.activeRun !== null) return 'running';
  const last = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(eq(chiefMessage.threadId, thread.id))
    .orderBy(desc(chiefMessage.createdAt), desc(sql`rowid`))
    .get();
  if (last === undefined) return 'done';
  if (last.id.startsWith(CHIEF_ERROR_PREFIX)) {
    const parsed = chiefTurnErrorContentSchema.safeParse(plainObject(last.content));
    return isQuotaFailure(parsed.success ? parsed.data.message : null, null) ? 'quota' : 'failed';
  }
  if (last.id.startsWith(CHIEF_STOP_ROW_ID_PREFIX)) return 'stopped';
  return 'done';
}

function threadListRow(db: Db, thread: ThreadListing, withCounts: boolean): RunListRow {
  const status = threadStatusOf(db, thread);
  const toolCount = withCounts
    ? (db
        .select({ n: sql<number>`count(*)` })
        .from(chiefMessage)
        .where(
          and(
            eq(chiefMessage.threadId, thread.id),
            sql`json_valid(${chiefMessage.content}) and json_extract(${chiefMessage.content}, '$.kind') = 'toolcall'`,
          ),
        )
        .get()?.n ?? 0)
    : 0;
  const models = withCounts
    ? db
        .selectDistinct({ model: chiefTurnUsage.model })
        .from(chiefTurnUsage)
        .where(eq(chiefTurnUsage.threadId, thread.id))
        .all()
        .map((row) => row.model)
    : [];
  return {
    id: thread.id,
    kind: 'coordinator',
    runPath: runTracePath(thread.id),
    threadId: thread.id,
    at: thread.createdAt,
    status,
    quiet: false,
    firstLine: redactedFirstLine(thread.title),
    woke: false,
    source: thread.projectName,
    toolCount,
    ...(models.length > 0 ? { models } : {}),
    durationMs: status === 'running' ? null : Math.max(0, thread.updatedAt - thread.createdAt),
  };
}

type ListedRun =
  | { kind: 'worker'; listing: WorkerListing; row: RunListRow }
  | { kind: 'thread'; thread: ThreadListing; row: RunListRow };

function recordsOf(
  db: Db,
  cache: Map<string, StreamRecord[]>,
  sessionId: string,
  env: RunTraceEnvironment | undefined,
): StreamRecord[] {
  const cached = cache.get(sessionId);
  if (cached !== undefined) return cached;
  const records = readSessionStream(db, sessionId, env).records;
  cache.set(sessionId, records);
  return records;
}

function problemCounts(
  db: Db,
  teamId: string,
  env: RunTraceEnvironment | undefined,
): { threadId: string; count: number }[] {
  const cache = new Map<string, StreamRecord[]>();
  const counts = new Map<string, number>();
  const bump = (threadId: string | null): void => {
    if (threadId === null) return;
    counts.set(threadId, (counts.get(threadId) ?? 0) + 1);
  };
  for (const listing of workerListings(db, teamId, { limit: 50, problems: false }, null)) {
    if (!isProblemStatus(resolveWorkerStatus(db, cache, listing.owner, env))) continue;
    bump(listingParentThread(db, teamId, listing)?.id ?? null);
  }
  for (const thread of threadListings(db, teamId, { limit: 50, problems: false }, null)) {
    if (isProblemStatus(threadStatusOf(db, thread))) bump(thread.id);
  }
  return [...counts.entries()].map(([threadId, count]) => ({ threadId, count }));
}

const newestFirst = (a: RunListRow, b: RunListRow) =>
  b.at - a.at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

function dedupeNewestRuns(rows: readonly RunListRow[]): RunListRow[] {
  const seen = new Set<string>();
  return [...rows].sort(newestFirst).filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

export function listRuns(
  db: Db,
  teamId: string,
  query: RunListQuery,
  env?: RunTraceEnvironment,
): RunListPage {
  if (query.thread !== undefined && teamThread(db, query.thread, teamId) === undefined)
    throw new HttpError(404, `thread ${query.thread}`);
  const cursor = query.before === undefined ? null : parseCursor(query.before);
  const cache = new Map<string, StreamRecord[]>();

  const listings: ListedRun[] = workerListings(db, teamId, query, cursor).map((listing) => ({
    kind: 'worker',
    listing,
    row: cheapWorkerListRow(
      db,
      teamId,
      listing,
      resolveWorkerStatus(db, cache, listing.owner, env),
    ),
  }));
  const threadRuns: ListedRun[] = threadListings(db, teamId, query, cursor).map((thread) => ({
    kind: 'thread',
    thread,
    row: threadListRow(db, thread, false),
  }));
  const legacy = query.thread === undefined ? taskRows(db, teamId, query, cursor) : [];
  const combined = dedupeNewestRuns(
    [...listings, ...threadRuns]
      .filter((entry) => !query.problems || isProblemStatus(entry.row.status))
      .map((entry) => entry.row)
      .concat(legacy),
  );
  const pageRows = combined.slice(0, query.limit);
  const pageIds = new Set(pageRows.map((row) => row.id));
  const runs = dedupeNewestRuns(
    [...listings, ...threadRuns]
      .filter((entry) => pageIds.has(entry.row.id))
      .map((entry) =>
        entry.kind === 'worker'
          ? workerListRow(
              db,
              teamId,
              entry.listing,
              entry.row.status,
              recordsOf(db, cache, entry.listing.owner.id, env),
            )
          : threadListRow(db, entry.thread, true),
      )
      .concat(legacy.filter((row) => pageIds.has(row.id))),
  ).slice(0, query.limit);
  const last = pageRows.at(-1);
  return {
    runs,
    nextCursor:
      combined.length > query.limit && last !== undefined ? `${last.at}:${last.id}` : null,
    ...(query.includeCounts && cursor === null
      ? { problemCounts: problemCounts(db, teamId, env) }
      : {}),
  };
}
