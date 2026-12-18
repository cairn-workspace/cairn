import {
  classifyTool,
  type ToolAction,
  toolActionLabel,
  userQuestionOf,
} from '@botiverse/oar/observe';
import {
  ACCOUNT_SWITCH_EVENT,
  accountSwitchRecordSchema,
  gitReceiptOfStreamPayload,
  OAR_TOOL_PAYLOAD_TRUNCATED_KEY,
  type OarSessionStatus,
  ownerWordsOfWorkerPrompt,
  type Phase,
  type StreamRecord,
  systemInputSourceOf,
} from '@cairn/shared';

type UnknownObject = Record<string, unknown>;

export interface OarDisplayQuestionOption {
  label: string;
  description: string | null;
  recommended: boolean;
  decision: string | null;
}

export interface OarDisplayQuestion {
  header: string | null;
  question: string;
  options: OarDisplayQuestionOption[];
  multiSelect: boolean;
}

export interface OarDisplayAnswer {
  header: string | null;
  choices: string[];
  text: string | null;
}

interface OarDisplayBase {
  id: string;
  sessionId: string;
  runEpoch: number;
  oarSeq: number;
  globalSeq: number;
  at: number;
  title: string | null;
  text: string;
  status: string | null;
  messageId: string | null;
  agentPath: string[];
  spanId: string | null;
  payload: unknown;
}

export interface OarUserDisplay extends OarDisplayBase {
  kind: 'user';
  markdown: string;
}

export interface OarNoticeDisplay extends OarDisplayBase {
  kind: 'notice';
  source: string;
}

export interface OarAssistantDisplay extends OarDisplayBase {
  kind: 'assistant';
  markdown: string;
}

export interface OarThinkingDisplay extends OarDisplayBase {
  kind: 'thinking';
}

export interface OarToolDisplay extends OarDisplayBase {
  kind: 'tool';
  callId: string | null;
  name: string | null;
  input: unknown;
  output: unknown;
  isError: boolean;
  truncatedSeqs?: readonly number[] | undefined;
}

export interface OarQuestionDisplay extends OarDisplayBase {
  kind: 'question';
  requestId: string | null;
  questions: OarDisplayQuestion[];
  answers: OarDisplayAnswer[] | null;
}

export interface OarApprovalDisplay extends OarDisplayBase {
  kind: 'approval';
  requestId: string | null;
  action: string | null;
  decision: string | null;
  questions: OarDisplayQuestion[];
  answers: OarDisplayAnswer[] | null;
}

export interface OarUsageDisplay extends OarDisplayBase {
  kind: 'usage';
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number | null;
  costUsd: number | null;
  durationMs: number | null;
}

export interface OarErrorDisplay extends OarDisplayBase {
  kind: 'error';
  code: string | null;
}

export interface OarLifecycleDisplay extends OarDisplayBase {
  kind: 'lifecycle';
  state: string | null;
}

export interface OarRawDisplay extends OarDisplayBase {
  kind: 'raw';
  recordKind: string;
}

export type OarStreamDisplayItem =
  | OarUserDisplay
  | OarNoticeDisplay
  | OarAssistantDisplay
  | OarThinkingDisplay
  | OarToolDisplay
  | OarQuestionDisplay
  | OarApprovalDisplay
  | OarUsageDisplay
  | OarErrorDisplay
  | OarLifecycleDisplay
  | OarRawDisplay;

const TEXT_KEYS = [
  'text',
  'markdown',
  'content',
  'message',
  'delta',
  'chunk',
  'thinking',
  'output',
  'result',
  'response',
  'description',
  'error',
  'summary',
  'outcome',
  'reason',
  'input',
  'outputDelta',
  'output_delta',
] as const;

export function isObject(value: unknown): value is UnknownObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function safeGet(object: UnknownObject, key: string): unknown {
  try {
    return object[key];
  } catch {
    return undefined;
  }
}

function firstField(object: UnknownObject, keys: readonly string[]): unknown {
  for (const key of keys) {
    const value = safeGet(object, key);
    if (value !== undefined) return value;
  }
  return undefined;
}

function nestedField(
  object: UnknownObject,
  containers: readonly string[],
  keys: readonly string[],
): unknown {
  const direct = firstField(object, keys);
  if (direct !== undefined) return direct;
  for (const containerKey of containers) {
    const container = safeGet(object, containerKey);
    if (!isObject(container)) continue;
    const value = firstField(container, keys);
    if (value !== undefined) return value;
  }
  return undefined;
}

export function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function firstString(object: UnknownObject, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = nonEmptyString(safeGet(object, key));
    if (value !== null) return value;
  }
  return null;
}

function textFromUnknown(value: unknown, seen = new WeakSet<object>()): string | null {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) return null;
    seen.add(value);
    const parts: string[] = [];
    for (const item of value) {
      const text = textFromUnknown(item, seen);
      if (text !== null && text !== '') parts.push(text);
    }
    seen.delete(value);
    return parts.length === 0 ? null : parts.join('');
  }
  if (!isObject(value) || seen.has(value)) return null;
  seen.add(value);
  for (const key of TEXT_KEYS) {
    const child = safeGet(value, key);
    if (child === undefined) continue;
    const text = textFromUnknown(child, seen);
    if (text !== null && text !== '') {
      seen.delete(value);
      return text;
    }
  }
  seen.delete(value);
  return null;
}

function canonicalStatus(value: string | null): string | null {
  if (value === null) return null;
  const lower = value.toLowerCase();
  if (['complete', 'completed', 'success', 'succeeded', 'done'].includes(lower)) return 'done';
  if (['error', 'errored', 'failure', 'failed'].includes(lower)) return 'failed';
  if (['cancelled', 'canceled', 'aborted', 'stopped'].includes(lower)) return 'cancelled';
  if (['answer', 'answered'].includes(lower)) return 'answered';
  if (['pending', 'waiting', 'queued'].includes(lower)) return 'pending';
  if (['running', 'started', 'in_progress', 'in-progress'].includes(lower)) {
    return 'running';
  }
  return value;
}

function explicitStatus(payload: unknown): string | null {
  if (!isObject(payload)) return null;
  return canonicalStatus(firstString(payload, ['status', 'state', 'outcome', 'phase']));
}

function booleanField(object: UnknownObject, keys: readonly string[]): boolean {
  for (const key of keys) {
    if (safeGet(object, key) === true) return true;
  }
  return false;
}

function numberField(object: UnknownObject, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = safeGet(object, key);
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return null;
}

function optionOf(value: unknown): OarDisplayQuestionOption | null {
  if (typeof value === 'string') {
    const label = nonEmptyString(value);
    return label === null ? null : { label, description: null, recommended: false, decision: null };
  }
  if (!isObject(value)) return null;
  const label = firstString(value, ['label', 'text', 'title']);
  if (label === null) return null;
  return {
    label,
    description: firstString(value, ['description', 'detail', 'message']),
    recommended: booleanField(value, ['recommended']),
    decision: firstString(value, ['decision']),
  };
}

function questionOf(value: unknown): OarDisplayQuestion | null {
  if (typeof value === 'string') {
    const question = nonEmptyString(value);
    return question === null ? null : { header: null, question, options: [], multiSelect: false };
  }
  if (!isObject(value)) return null;
  const questionValue = firstField(value, ['question', 'text', 'prompt', 'message']);
  const questionText = textFromUnknown(questionValue);
  const question = questionText === null ? '' : questionText.trim();
  const optionsValue = firstField(value, ['options', 'choices']);
  const options = Array.isArray(optionsValue)
    ? optionsValue
        .map(optionOf)
        .filter((option): option is OarDisplayQuestionOption => option !== null)
    : [];
  if (question === '' && options.length === 0) return null;
  return {
    header: firstString(value, ['header', 'title', 'label']),
    question,
    options,
    multiSelect: booleanField(value, ['multiSelect', 'multi_select', 'multiple']),
  };
}

export function streamToolRuntimeOf(payload: unknown): string {
  if (!isObject(payload)) return 'claude';
  return firstString(payload, ['runtime', 'runtimeId', 'harness']) ?? 'claude';
}

const CLASSIFY_INPUT_KEYS = [
  'name',
  'command',
  'description',
  'durationMs',
  'path',
  'file_path',
  'filePath',
  'file',
  'notebook_path',
  'Path',
  'target_file',
  'TargetFile',
  'pattern',
  'query',
  'url',
  'cwd',
  'workdir',
] as const;

const CLASSIFY_STRING_MAX_CHARS = 4_096;

function compactInputJsonForClassify(input: unknown): string | undefined {
  if (typeof input === 'string') {
    return input.length > CLASSIFY_STRING_MAX_CHARS
      ? input.slice(0, CLASSIFY_STRING_MAX_CHARS)
      : input;
  }
  if (input === undefined) return undefined;
  if (Array.isArray(input)) {
    const compactChanges = input.slice(0, 40).map((entry) => {
      if (!isObject(entry)) return entry;
      const path = safeGet(entry, 'path');
      const kind = safeGet(entry, 'kind');
      const movePath = isObject(kind) ? safeGet(kind, 'move_path') : undefined;
      return {
        ...(typeof path === 'string' ? { path } : {}),
        ...(typeof movePath === 'string' ? { kind: { move_path: movePath } } : {}),
      };
    });
    try {
      return JSON.stringify(compactChanges);
    } catch {
      return undefined;
    }
  }
  if (isObject(input)) {
    const subset: Record<string, unknown> = {};
    let count = 0;
    for (const key of CLASSIFY_INPUT_KEYS) {
      const value = safeGet(input, key);
      if (value === undefined) continue;
      if (typeof value === 'string') {
        subset[key] =
          value.length > CLASSIFY_STRING_MAX_CHARS
            ? value.slice(0, CLASSIFY_STRING_MAX_CHARS)
            : value;
        count += 1;
      } else if (typeof value === 'number' || typeof value === 'boolean') {
        subset[key] = value;
        count += 1;
      }
    }
    if (count === 0) return undefined;
    try {
      return JSON.stringify(subset);
    } catch {
      return undefined;
    }
  }
  try {
    return JSON.stringify(input);
  } catch {
    return undefined;
  }
}

export function classifyStreamTool(item: {
  name: string | null;
  title: string | null;
  input: unknown;
  status: string | null;
  isError: boolean;
  payload: unknown;
}): { action: ToolAction; label: string } {
  const toolName = item.name ?? item.title ?? '';
  const inputJson = compactInputJsonForClassify(item.input);
  const action = classifyTool(streamToolRuntimeOf(item.payload), toolName, inputJson);
  const state =
    item.isError || item.status === 'failed'
      ? 'failed'
      : item.status === 'running' || item.status === 'streaming'
        ? 'running'
        : 'done';
  return { action, label: toolActionLabel(action.kind, state) };
}

export function questionsOf(payload: unknown): OarDisplayQuestion[] {
  if (!isObject(payload)) return [];
  const requestType = firstString(payload, ['type', 'method']);
  if (requestType !== null) {
    const prompt = userQuestionOf(requestType, safeGet(payload, 'body') ?? payload);
    if (prompt !== null) {
      return prompt.questions.map((entry) => ({
        header: entry.header ?? null,
        question: entry.question,
        multiSelect: entry.multiSelect,
        options: (entry.options ?? []).map((opt) => ({
          label: opt.label,
          description: opt.description ?? null,
          recommended: false,
          decision: null,
        })),
      }));
    }
  }
  const many = firstField(payload, ['questions', 'items']);
  const source = Array.isArray(many) ? many : many !== undefined ? [many] : [];
  const questions = source
    .map(questionOf)
    .filter((question): question is OarDisplayQuestion => question !== null);
  if (questions.length > 0) return questions;
  const single = firstField(payload, ['question', 'prompt']);
  const question = questionOf(single);
  return question === null ? [] : [question];
}

function answerOf(value: unknown): OarDisplayAnswer | null {
  if (typeof value === 'string') {
    const text = nonEmptyString(value);
    return text === null ? null : { header: null, choices: [], text };
  }
  if (!isObject(value)) return null;
  const choicesValue = firstField(value, ['choices', 'selected']);
  const choices = Array.isArray(choicesValue)
    ? choicesValue
        .map((choice) => nonEmptyString(choice))
        .filter((choice): choice is string => choice !== null)
    : [];
  const singleChoice = nonEmptyString(firstField(value, ['choice', 'label']));
  if (singleChoice !== null && !choices.includes(singleChoice)) choices.push(singleChoice);
  const text = nonEmptyString(firstField(value, ['text', 'answer', 'message']));
  if (choices.length === 0 && text === null) return null;
  return {
    header: firstString(value, ['header', 'title', 'label']),
    choices,
    text,
  };
}

export function answersOf(payload: unknown): OarDisplayAnswer[] | null {
  if (!isObject(payload)) return null;
  const value = safeGet(payload, 'answers');
  if (!Array.isArray(value)) return null;
  return value.map(answerOf).filter((answer): answer is OarDisplayAnswer => answer !== null);
}

function requestIdOf(payload: unknown): string | null {
  if (!isObject(payload)) return null;
  return firstString(payload, ['requestId', 'request_id', 'id']);
}

function baseOf(
  record: StreamRecord,
  title: string | null,
  text: string,
  status: string | null,
): Omit<OarDisplayBase, 'payload'> {
  const payload = isObject(record.payload) ? record.payload : null;
  const agentPathValue = payload === null ? undefined : safeGet(payload, 'agentPath');
  const agentPath = Array.isArray(agentPathValue)
    ? agentPathValue
        .map((part) => nonEmptyString(part))
        .filter((part): part is string => part !== null)
    : [];
  return {
    id: `${record.sessionId}:${record.globalSeq}`,
    sessionId: record.sessionId,
    runEpoch: record.runEpoch,
    oarSeq: record.oarSeq,
    globalSeq: record.globalSeq,
    at: record.at,
    title,
    text,
    status,
    messageId:
      payload === null
        ? null
        : firstString(payload, ['messageId', 'message_id', 'nativeMessageId', 'native_message_id']),
    agentPath,
    spanId: payload === null ? null : firstString(payload, ['spanId', 'span_id']),
  };
}

function titleOf(payload: unknown): string | null {
  if (!isObject(payload)) return null;
  return firstString(payload, ['title', 'label', 'header']);
}

function toolNameOf(payload: UnknownObject): string | null {
  const direct = firstString(payload, ['name', 'toolName', 'tool_name']);
  if (direct !== null) return direct;
  const tool = safeGet(payload, 'tool');
  if (typeof tool === 'string') return nonEmptyString(tool);
  if (isObject(tool)) return firstString(tool, ['name', 'toolName', 'tool_name']);
  for (const key of ['toolCall', 'tool_call', 'call']) {
    const nested = safeGet(payload, key);
    if (isObject(nested)) {
      const name = firstString(nested, ['name', 'toolName', 'tool_name']);
      if (name !== null) return name;
    }
  }
  return null;
}

function toolIsError(payload: UnknownObject): boolean {
  if (booleanField(payload, ['isError', 'is_error'])) return true;
  if (safeGet(payload, 'result') === 'failed') return true;
  const error = safeGet(payload, 'error');
  return error !== undefined && error !== null && error !== false && error !== '';
}

function toolOutputOf(payload: UnknownObject): unknown {
  const result = safeGet(payload, 'result');
  const resultIsEventOutcome = result === 'ok' || result === 'failed';
  const keys = resultIsEventOutcome
    ? ['output', 'content', 'response']
    : ['output', 'content', 'response', 'result'];
  const output = nestedField(
    payload,
    ['toolResult', 'tool_result', 'toolCall', 'tool_call', 'call'],
    keys,
  );
  const delta = nestedField(
    payload,
    ['toolResult', 'tool_result', 'toolCall', 'tool_call', 'call'],
    ['outputDelta', 'output_delta'],
  );
  if (typeof output === 'string' && typeof delta === 'string') return output + delta;
  return output ?? delta;
}

function usageObject(payload: unknown): UnknownObject | null {
  if (!isObject(payload)) return null;
  for (const key of [
    'usage',
    'tokenUsage',
    'token_usage',
    'modelUsage',
    'model_usage',
    'contextUsage',
    'context_usage',
  ]) {
    const nested = safeGet(payload, key);
    if (!isObject(nested)) continue;
    const context = safeGet(nested, 'context');
    if (isObject(context)) return context;
    for (const totalsKey of ['tokens', 'total']) {
      const totals = safeGet(nested, totalsKey);
      if (isObject(totals)) return totals;
    }
    return nested;
  }
  // A `usage_update` may carry its counters in a context-shaped object rather
  // than under `usage`; read those too so the row stays a compact usage line
  // instead of falling back to a raw JSON block.
  const context = safeGet(payload, 'context');
  if (isObject(context)) return context;
  return payload;
}

function previewValue(value: unknown, depth: number, seen: WeakSet<object>): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return depth === 0 ? value : JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'function') return '[Function]';
  if (typeof value === 'symbol') return String(value);
  if (typeof value !== 'object') return String(value);
  if (seen.has(value)) return '[Circular]';
  if (depth >= 4) return Array.isArray(value) ? '[Array]' : '[Object]';
  seen.add(value);
  if (Array.isArray(value)) {
    const parts = value.slice(0, 12).map((item) => previewValue(item, depth + 1, seen));
    if (value.length > 12) parts.push('…');
    seen.delete(value);
    return `[${parts.join(',')}]`;
  }
  let keys: string[] = [];
  try {
    keys = Object.keys(value);
  } catch {
    keys = [];
  }
  const parts = keys.slice(0, 12).map((key) => {
    const child = previewValue(safeGet(value as UnknownObject, key), depth + 1, seen);
    return `${JSON.stringify(key)}:${child}`;
  });
  if (keys.length > 12) parts.push('…');
  seen.delete(value);
  return `{${parts.join(',')}}`;
}

function previewUnknown(value: unknown): string {
  const preview = previewValue(value, 0, new WeakSet<object>());
  const chars = Array.from(preview);
  if (chars.length <= 500) return preview;
  return `${chars.slice(0, 499).join('')}…`;
}

function questionText(questions: readonly OarDisplayQuestion[]): string {
  return questions
    .map((question) => question.question)
    .filter((question) => question !== '')
    .join('\n');
}

function questionAnswersPresent(answers: OarDisplayAnswer[] | null): boolean {
  return answers !== null && answers.length > 0;
}

function displayTool(record: StreamRecord, payload: UnknownObject | null): OarToolDisplay {
  const object = payload ?? {};
  const name = payload === null ? null : toolNameOf(object);
  const callId = payload === null ? null : firstString(object, ['callId', 'call_id', 'id']);
  const input = nestedField(
    object,
    ['toolCall', 'tool_call', 'call'],
    ['input', 'args', 'arguments', 'parameters'],
  );
  const output = toolOutputOf(object);
  const isError = payload !== null && toolIsError(object);
  const eventKind = payload === null ? null : firstString(object, ['kind', 'type']);
  const stage = payload === null ? null : firstString(object, ['stage']);
  const result = payload === null ? null : firstString(object, ['result']);
  let status = explicitStatus(payload);
  if (status === null) {
    if (isError) status = 'failed';
    else if (
      eventKind === 'tool_call_ended' ||
      stage === 'ended' ||
      result === 'ok' ||
      (!eventKind?.startsWith('tool_call_') &&
        (output !== undefined ||
          firstField(object, [
            'endedAt',
            'ended_at',
            'finishedAt',
            'finished_at',
            'completedAt',
          ]) !== undefined))
    ) {
      status = 'done';
    } else {
      status = 'running';
    }
  }
  const title = titleOf(payload) ?? name;
  const truncated = payload !== null && safeGet(payload, OAR_TOOL_PAYLOAD_TRUNCATED_KEY) === true;
  return {
    ...baseOf(record, title, textFromUnknown(payload) ?? '', status),
    kind: 'tool',
    callId,
    name,
    input,
    output,
    isError,
    ...(truncated ? { truncatedSeqs: [record.globalSeq] } : {}),
    payload: record.payload,
  };
}

function displayQuestion(record: StreamRecord, payload: unknown): OarQuestionDisplay {
  const questions = questionsOf(payload);
  const answers = answersOf(payload);
  const object = isObject(payload) ? payload : null;
  const cancelled =
    object !== null && firstField(object, ['cancelReason', 'cancel_reason']) !== undefined;
  let status = explicitStatus(payload);
  if (status === null) {
    status = cancelled ? 'cancelled' : questionAnswersPresent(answers) ? 'answered' : 'pending';
  }
  const text = textFromUnknown(payload) ?? questionText(questions);
  return {
    ...baseOf(record, titleOf(payload) ?? questions[0]?.header ?? null, text, status),
    kind: 'question',
    requestId: requestIdOf(payload),
    questions,
    answers,
    payload: record.payload,
  };
}

function displayApproval(record: StreamRecord, payload: unknown): OarApprovalDisplay {
  const questions = questionsOf(payload);
  const answers = answersOf(payload);
  const object = isObject(payload) ? payload : null;
  const action =
    object === null ? null : firstString(object, ['action', 'operation', 'command', 'name']);
  const decision =
    object === null ? null : firstString(object, ['decision', 'choice', 'resolution']);
  let status = explicitStatus(payload);
  if (status === null) {
    status = decision !== null || questionAnswersPresent(answers) ? 'answered' : 'pending';
  }
  const text = textFromUnknown(payload) ?? questionText(questions);
  return {
    ...baseOf(record, titleOf(payload) ?? action ?? questions[0]?.header ?? null, text, status),
    kind: 'approval',
    requestId: requestIdOf(payload),
    action,
    decision,
    questions,
    answers,
    payload: record.payload,
  };
}

function displayUsage(record: StreamRecord, payload: unknown): OarUsageDisplay {
  const usage = usageObject(payload);
  const value = (keys: readonly string[]) => (usage === null ? null : numberField(usage, keys));
  return {
    ...baseOf(record, titleOf(payload), textFromUnknown(payload) ?? '', explicitStatus(payload)),
    kind: 'usage',
    inputTokens: value(['inputTokens', 'input_tokens', 'input', 'promptTokens', 'prompt_tokens']),
    outputTokens: value([
      'outputTokens',
      'output_tokens',
      'output',
      'completionTokens',
      'completion_tokens',
    ]),
    reasoningTokens: value(['reasoningTokens', 'reasoning_tokens', 'reasoning']),
    cacheReadTokens: value([
      'cacheReadTokens',
      'cache_read_input_tokens',
      'cacheRead',
      'cache_read',
    ]),
    cacheWriteTokens: value([
      'cacheWriteTokens',
      'cache_write_input_tokens',
      'cacheWrite',
      'cache_write',
    ]),
    totalTokens: value(['totalTokens', 'total_tokens', 'total']),
    costUsd: value(['costUsd', 'cost_usd', 'costTotal', 'cost_total', 'cost']),
    durationMs: value(['durationMs', 'duration_ms']),
    payload: record.payload,
  };
}

function displayRaw(record: StreamRecord, recordKind: string): OarRawDisplay {
  return {
    ...baseOf(
      record,
      titleOf(record.payload) ?? recordKind,
      textFromUnknown(record.payload) ?? previewUnknown(record.payload),
      explicitStatus(record.payload),
    ),
    kind: 'raw',
    recordKind,
    payload: record.payload,
  };
}

function errorCodeOf(payload: unknown): string | null {
  if (!isObject(payload)) return null;
  const direct = firstString(payload, ['code', 'failure']);
  if (direct !== null) return direct;
  const outcome = safeGet(payload, 'outcome');
  if (isObject(outcome)) {
    const outcomeCode = firstString(outcome, ['failure', 'code']);
    if (outcomeCode !== null) return outcomeCode;
  }
  return firstString(payload, ['type']);
}

const USAGE_LIMIT_TEXT = /quota|rate.?limit|usage limit|too many requests/i;

/**
 * True when an error record is a usage limit, by the server's own rule (`isQuotaOrRateLimitError` in the server's
 * quota-classifier), so the page waits for quota on the same turns the server parks or switches: OAR writes a limit as
 * a failed `turn_ended` with `failure: 'quota'` or `'rate_limited'`.
 */
export function isUsageLimitPayload(payload: unknown): boolean {
  if (!isObject(payload)) return false;
  const failure = safeGet(payload, 'failure');
  const code = safeGet(payload, 'code');
  if (failure === 'auth') return false;
  if (
    failure === 'quota' ||
    failure === 'rate_limited' ||
    safeGet(payload, 'outcome') === 'rate_limited' ||
    code === 'quota' ||
    code === 'rate_limited' ||
    safeGet(payload, 'status') === 429
  )
    return true;
  const text = ['reason', 'message', 'error', 'code']
    .map((key) => safeGet(payload, key))
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
  return text !== '' && USAGE_LIMIT_TEXT.test(text);
}

/** Outcomes a worker page can honestly badge as settled. */
export type OarWorkerTerminalStatus = 'completed' | 'failed' | 'rate_limited';

export function terminalStatusValue(value: unknown): OarWorkerTerminalStatus | null {
  if (typeof value !== 'string') return null;
  const raw = value.trim().toLowerCase();
  if (raw === 'completed' || raw === 'complete' || raw === 'done') return 'completed';
  if (raw === 'failed' || raw === 'failure' || raw === 'error') return 'failed';
  if (raw === 'rate_limited' || raw === 'rate-limited' || raw === 'ratelimited') {
    return 'rate_limited';
  }
  return null;
}

/** `limited`: the turn stopped on a usage limit and goes on once quota is back or the account is switched. */
export type OarStreamBadgeStatus =
  | 'running'
  | 'waiting_merge'
  | 'done'
  | 'failed'
  | 'cancelled'
  | 'limited';

export type OarWorkerChipStatus = OarStreamBadgeStatus | 'waiting_runner';

export type OarStepTraceState = 'running' | 'settled' | 'interrupted';

const ENDED_SESSION_STATUSES: ReadonlySet<OarSessionStatus> = new Set([
  'disposed',
  'completed',
  'failed',
  'interrupted',
]);
const TURN_SESSION_STATUSES: ReadonlySet<OarSessionStatus> = new Set(['opening', 'active']);

function endedSessionStatusOf(
  sessionStatus: OarSessionStatus,
  taskPhase: Phase | null | undefined,
): OarStreamBadgeStatus | null {
  if (sessionStatus === 'failed') return 'failed';
  if (sessionStatus === 'interrupted') return 'cancelled';
  if (taskPhase === 'waiting_merge') return 'waiting_merge';
  if (sessionStatus === 'completed' || taskPhase === 'done') return 'done';
  return null;
}

export function effectiveWorkerStreamStatus(
  badge: OarStreamBadgeStatus | null,
  taskPhase?: Phase | null,
  sessionStatus: OarSessionStatus | null = null,
): OarStreamBadgeStatus | null {
  if (taskPhase === 'failed') return 'failed';
  if (taskPhase === 'stopped' || taskPhase === 'closed') return 'cancelled';
  if (sessionStatus !== null && ENDED_SESSION_STATUSES.has(sessionStatus)) {
    return endedSessionStatusOf(sessionStatus, taskPhase);
  }
  if (taskPhase === 'waiting_merge') return badge === 'running' ? 'running' : 'waiting_merge';
  if (taskPhase === 'done') return 'done';
  if (badge === null && sessionStatus !== null && TURN_SESSION_STATUSES.has(sessionStatus)) {
    return 'running';
  }
  return badge;
}

export function workerChipStatusOf(
  badge: OarStreamBadgeStatus | null,
  taskPhase: Phase | null | undefined,
  sessionStatus: OarSessionStatus | null,
): OarWorkerChipStatus | null {
  const followUpRunning =
    taskPhase === 'done' &&
    sessionStatus !== null &&
    TURN_SESSION_STATUSES.has(sessionStatus) &&
    (badge === 'running' || badge === null);
  if (followUpRunning) return 'running';
  const effective = effectiveWorkerStreamStatus(badge, taskPhase, sessionStatus);
  return sessionStatus === 'parked_offline' && (effective === 'running' || effective === null)
    ? 'waiting_runner'
    : effective;
}

export function stepTraceStateOf(input: {
  streamStatus?: OarStreamBadgeStatus | null | undefined;
  taskPhase?: Phase | null | undefined;
  followedBy?: 'none' | 'content' | 'error' | undefined;
}): OarStepTraceState {
  if (input.followedBy === 'error') return 'interrupted';
  if (input.followedBy === 'content') return 'settled';
  const effective = effectiveWorkerStreamStatus(input.streamStatus ?? null, input.taskPhase);
  if (effective === 'failed' || effective === 'cancelled') return 'interrupted';
  if (effective === 'done' || effective === 'waiting_merge' || effective === 'limited') {
    return 'settled';
  }
  if (effective === 'running') return 'running';
  return 'settled';
}

function badgeStatusOfLifecycle(item: UnknownObject): OarStreamBadgeStatus | null {
  const raw =
    nonEmptyString(safeGet(item, 'state')) ??
    nonEmptyString(safeGet(item, 'title')) ??
    nonEmptyString(safeGet(item, 'status'));
  if (raw === null) return null;
  const state = raw.toLowerCase();
  if (state === 'turn_ended' || state === 'exited' || state === 'done' || state === 'completed') {
    return 'done';
  }
  // `turn_aborted` is the record the server writes when the owner stops a worker's turn.
  if (
    state === 'dispose_requested' ||
    state === 'turn_aborted' ||
    state === 'cancelled' ||
    state === 'canceled'
  ) {
    return 'cancelled';
  }
  if (state === 'failed' || state === 'error') return 'failed';
  if (
    state === 'open_requested' ||
    state === 'control_accepted' ||
    state === 'app_service_request' ||
    state === 'running' ||
    state === 'streaming'
  ) {
    return 'running';
  }
  return null;
}

/**
 * Reads lifecycle/error records only to drive the compact header status pill.
 * The records themselves stay out of the conversation stream.
 */
function isRootStreamRecord(record: { payload: unknown; agentPath?: readonly string[] }): boolean {
  if (Array.isArray(record.agentPath) && record.agentPath.length > 0) return false;
  if (isObject(record.payload)) {
    const path = safeGet(record.payload, 'agentPath');
    if (Array.isArray(path) && path.length > 0) return false;
  }
  return true;
}

/**
 * True when a record shows the worker went on after an outcome settled in run epoch `outcomeEpoch`: any record of a
 * later epoch, or the account switch (s125 `account_switch`, `switched`) that restarts it on another account.
 */
export function outlivesOutcome(
  record: { kind: string; runEpoch: number; payload: unknown; agentPath?: readonly string[] },
  outcomeEpoch: number,
  outcome?: OarStreamBadgeStatus | OarWorkerTerminalStatus | null,
): boolean {
  if (record.runEpoch > outcomeEpoch) return true;
  if (record.kind === 'lifecycle' && isObject(record.payload)) {
    const event = safeGet(record.payload, 'event');
    if (event === ACCOUNT_SWITCH_EVENT) {
      return accountSwitchRecordSchema.safeParse(record.payload).data?.state === 'switched';
    }
    if (
      (outcome === 'done' || outcome === 'completed') &&
      record.runEpoch === outcomeEpoch &&
      isRootStreamRecord(record) &&
      event === 'input_delivery'
    ) {
      const deliveryOutcome = safeGet(record.payload, 'outcome');
      return deliveryOutcome === 'landed' || deliveryOutcome === 'queued';
    }
    return false;
  }
  if (
    (outcome === 'done' || outcome === 'completed') &&
    record.runEpoch === outcomeEpoch &&
    isRootStreamRecord(record)
  ) {
    if (record.kind === 'tool') {
      return gitReceiptOfStreamPayload(record.payload) === null;
    }
    return (
      record.kind === 'assistant' ||
      record.kind === 'thinking' ||
      record.kind === 'question' ||
      record.kind === 'approval'
    );
  }
  return false;
}

export function streamBadgeStatusOf(input: {
  items: readonly OarStreamDisplayItem[];
  connection?: 'loading' | 'live' | 'reconnecting' | 'error' | null;
}): OarStreamBadgeStatus | null {
  let found: OarStreamBadgeStatus | null = null;
  let foundEpoch = 0;
  let resumedAfterOutcome = false;
  for (const entry of input.items) {
    if (!isObject(entry)) continue;
    if (found !== null && outlivesOutcome(entry, foundEpoch, found)) {
      found = null;
      resumedAfterOutcome = true;
    }
    const kind = nonEmptyString(safeGet(entry, 'kind'));
    if (kind === 'error') {
      found = isUsageLimitPayload(safeGet(entry, 'payload')) ? 'limited' : 'failed';
      foundEpoch = entry.runEpoch;
    } else if (kind === 'lifecycle') {
      const status = badgeStatusOfLifecycle(entry);
      if (status !== null) {
        found = status;
        foundEpoch = entry.runEpoch;
        resumedAfterOutcome = false;
      }
    }
  }
  if (found !== null) return found;
  if (input.connection === 'error') return 'failed';
  if (input.connection === 'loading') return null;
  return resumedAfterOutcome ? 'running' : null;
}

/** The payload of the latest record of `kind` the worker's own agent wrote (empty `agentPath`) that `read` accepts. */
function latestRootReading<T>(
  records: readonly StreamRecord[],
  kind: StreamRecord['kind'],
  read: (payload: UnknownObject) => T | null,
): T | null {
  let found: { seq: number; value: T } | null = null;
  for (const record of records) {
    if (record.kind !== kind || !isObject(record.payload)) continue;
    const path = safeGet(record.payload, 'agentPath');
    if (Array.isArray(path) && path.length > 0) continue;
    if (found !== null && found.seq > record.globalSeq) continue;
    const value = read(record.payload);
    if (value !== null) found = { seq: record.globalSeq, value };
  }
  return found?.value ?? null;
}

/** How full the worker's context was when its latest turn settled, from its latest `usage.context` record. */
export function workerContextOf(
  records: readonly StreamRecord[],
): { tokens: number; contextWindow: number } | null {
  return latestRootReading(records, 'usage', (payload) => {
    const usage = safeGet(payload, 'usage');
    const context = isObject(usage) ? safeGet(usage, 'context') : undefined;
    if (!isObject(context)) return null;
    const tokens = safeGet(context, 'tokens');
    const contextWindow = safeGet(context, 'contextWindow');
    return typeof tokens === 'number' && typeof contextWindow === 'number' && contextWindow > 0
      ? { tokens, contextWindow }
      : null;
  });
}

export function displayItemOfStreamRecord(record: StreamRecord): OarStreamDisplayItem {
  const payload = record.payload;
  const object = isObject(payload) ? payload : null;
  const text = textFromUnknown(payload) ?? '';
  const title = titleOf(payload);
  const status = explicitStatus(payload);
  switch (record.kind) {
    case 'user': {
      const source = systemInputSourceOf(payload);
      if (source !== null) {
        return { ...baseOf(record, title, text, status), kind: 'notice', source, payload };
      }
      const ownerText = ownerWordsOfWorkerPrompt(text);
      return {
        ...baseOf(record, title, ownerText, status),
        kind: 'user',
        markdown: ownerText,
        payload,
      };
    }
    case 'assistant':
      return {
        ...baseOf(record, title, text, status),
        kind: 'assistant',
        markdown: text,
        payload,
      };
    case 'thinking':
      return { ...baseOf(record, title, text, status), kind: 'thinking', payload };
    case 'tool':
      return displayTool(record, object);
    case 'question':
      return displayQuestion(record, payload);
    case 'approval':
      return displayApproval(record, payload);
    case 'usage':
      return displayUsage(record, payload);
    case 'error': {
      const code = errorCodeOf(payload);
      return {
        ...baseOf(record, title ?? code, text, status ?? 'failed'),
        kind: 'error',
        code,
        payload,
      };
    }
    case 'lifecycle': {
      const state =
        object === null
          ? null
          : firstString(object, ['state', 'status', 'lifecycle', 'event', 'to', 'kind', 'type']);
      return {
        ...baseOf(record, title ?? state, text, status ?? state),
        kind: 'lifecycle',
        state,
        payload,
      };
    }
    case 'raw':
    case 'checkpoint':
      return displayRaw(record, record.kind);
    default:
      return displayRaw(record, String(record.kind));
  }
}

function validSeq(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** Engineering records drive the header pill and RunTrace, never a chat row. */
function isNonVisibleDisplay(item: OarStreamDisplayItem): boolean {
  return item.kind === 'usage' || item.kind === 'lifecycle' || item.kind === 'raw';
}

function sameAgentPath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

/**
 * Streaming chunks from one turn share a `runEpoch` and `agentPath`. A chunk
 * without a `messageId` still belongs to the same turn, so null is a wildcard;
 * only two different non-null ids prove a real message boundary.
 */
function sameTurnChunk(left: OarDisplayBase, right: OarDisplayBase): boolean {
  return (
    left.sessionId === right.sessionId &&
    left.runEpoch === right.runEpoch &&
    sameAgentPath(left.agentPath, right.agentPath) &&
    (left.messageId === null || right.messageId === null || left.messageId === right.messageId)
  );
}

function mergeTruncatedSeqs(
  left: readonly number[] | undefined,
  right: readonly number[] | undefined,
): readonly number[] | undefined {
  if (left === undefined || left.length === 0) return right;
  if (right === undefined || right.length === 0) return left;
  const combined = [...left];
  for (const seq of right) {
    if (!combined.includes(seq)) combined.push(seq);
  }
  return combined;
}

function mergeToolCall(left: OarToolDisplay, right: OarToolDisplay): OarToolDisplay {
  const leftTerminal =
    left.status === 'done' || left.status === 'failed' || left.status === 'cancelled';
  const rightRunning = right.status === 'running' || right.status === 'streaming';
  const truncatedSeqs = mergeTruncatedSeqs(left.truncatedSeqs, right.truncatedSeqs);
  return {
    ...left,
    name: right.name ?? left.name,
    title: left.title ?? right.title,
    input: right.input ?? left.input,
    output: right.output ?? left.output,
    isError: left.isError || right.isError,
    // An end frame always settles a started frame; a progress frame never
    // un-settles one.
    status: leftTerminal && rightRunning ? left.status : (right.status ?? left.status),
    text: right.text === '' ? left.text : right.text,
    spanId: right.spanId ?? left.spanId,
    ...(truncatedSeqs !== undefined ? { truncatedSeqs } : {}),
    payload: right.payload,
  };
}

/**
 * Turn raw stream display items into conversation rows. Adjacent assistant or
 * thinking chunks of one turn become one bubble; a started/ended tool pair
 * becomes one tool row. L3 records (usage, lifecycle, raw) are skipped, so an
 * interleaved `usage_update` never splits a reply. Only real conversation
 * boundaries (user, tool, question, approval, error) end a run.
 */
/** The text a prompt, steer or queue request sent to the runtime. */
const isInputItem = (item: OarStreamDisplayItem) => item.kind === 'user' || item.kind === 'notice';

function sentUserInput(item: OarStreamDisplayItem): string | null {
  if (!isInputItem(item) || !isObject(item.payload)) return null;
  if (nonEmptyString(safeGet(item.payload, 'control')) === null) return null;
  return nonEmptyString(safeGet(item.payload, 'input'));
}

/**
 * The text of a message recorded with its client message id: the server writes the owner's follow-up (or 「合并」's
 * instruction) at the settled epoch before resuming, and the resumed runtime then records its own prompt of it.
 */
function recordedUserInput(item: OarStreamDisplayItem): string | null {
  if (!isInputItem(item) || !isObject(item.payload)) return null;
  if (nonEmptyString(safeGet(item.payload, 'clientMessageId')) === null) return null;
  return nonEmptyString(safeGet(item.payload, 'text'));
}

/** The text of the runtime's own `user_message` frame, which repeats a sent request once it runs. */
function echoedUserInput(item: OarStreamDisplayItem): string | null {
  if (!isInputItem(item) || !isObject(item.payload)) return null;
  if (safeGet(item.payload, 'event') !== 'user_message') return null;
  return nonEmptyString(safeGet(item.payload, 'input'));
}

export function coalesceStreamDisplayItems(
  items: readonly OarStreamDisplayItem[],
): OarStreamDisplayItem[] {
  const coalesced: OarStreamDisplayItem[] = [];
  // Sent inputs still waiting for the runtime's echo: the echo is the same message, shown once.
  const awaitingEcho = new Map<string, number>();
  // Messages recorded with their client message id, until the runtime's own copy of them arrives.
  const awaitingRuntime = new Map<string, number>();
  const take = (counts: Map<string, number>, text: string | null) => {
    const count = text === null ? 0 : (counts.get(text) ?? 0);
    if (text === null || count === 0) return false;
    counts.set(text, count - 1);
    return true;
  };
  const add = (counts: Map<string, number>, text: string) =>
    counts.set(text, (counts.get(text) ?? 0) + 1);
  let pendingAssistant: {
    base: OarAssistantDisplay;
    markdownParts: string[];
    textParts: string[];
    status: string | null;
    title: string | null;
    spanId: string | null;
    payload: unknown;
  } | null = null;
  let pendingThinking: {
    base: OarThinkingDisplay;
    textParts: string[];
    status: string | null;
    title: string | null;
    spanId: string | null;
    payload: unknown;
  } | null = null;
  const flushPending = () => {
    if (pendingAssistant !== null) {
      coalesced[coalesced.length - 1] =
        pendingAssistant.markdownParts.length === 1
          ? pendingAssistant.base
          : {
              ...pendingAssistant.base,
              markdown: pendingAssistant.markdownParts.join(''),
              text: pendingAssistant.textParts.join(''),
              status: pendingAssistant.status,
              title: pendingAssistant.title,
              spanId: pendingAssistant.spanId,
              payload: pendingAssistant.payload,
            };
      pendingAssistant = null;
    }
    if (pendingThinking !== null) {
      coalesced[coalesced.length - 1] =
        pendingThinking.textParts.length === 1
          ? pendingThinking.base
          : {
              ...pendingThinking.base,
              text: pendingThinking.textParts.join(''),
              status: pendingThinking.status,
              title: pendingThinking.title,
              spanId: pendingThinking.spanId,
              payload: pendingThinking.payload,
            };
      pendingThinking = null;
    }
  };
  for (const raw of items) {
    if (typeof raw !== 'object' || raw === null) continue;
    const item = raw;
    if (isNonVisibleDisplay(item)) continue;
    const echoed = echoedUserInput(item);
    if (take(awaitingEcho, echoed) || take(awaitingRuntime, echoed)) continue;
    const sent = sentUserInput(item);
    if (sent !== null) {
      add(awaitingEcho, sent);
      if (take(awaitingRuntime, sent)) continue;
    }
    const recorded = recordedUserInput(item);
    if (recorded !== null) add(awaitingRuntime, recorded);
    if (pendingAssistant !== null) {
      if (item.kind === 'assistant' && sameTurnChunk(pendingAssistant.base, item)) {
        pendingAssistant.markdownParts.push(item.markdown);
        pendingAssistant.textParts.push(item.text);
        pendingAssistant.status = item.status ?? pendingAssistant.status;
        pendingAssistant.title = pendingAssistant.title ?? item.title;
        pendingAssistant.spanId = item.spanId ?? pendingAssistant.spanId;
        pendingAssistant.payload = item.payload;
        continue;
      }
      flushPending();
    } else if (pendingThinking !== null) {
      if (item.kind === 'thinking' && sameTurnChunk(pendingThinking.base, item)) {
        pendingThinking.textParts.push(item.text);
        pendingThinking.status = item.status ?? pendingThinking.status;
        pendingThinking.title = pendingThinking.title ?? item.title;
        pendingThinking.spanId = item.spanId ?? pendingThinking.spanId;
        pendingThinking.payload = item.payload;
        continue;
      }
      flushPending();
    }
    const last = coalesced.at(-1);
    if (
      last !== undefined &&
      item.kind === 'tool' &&
      last.kind === 'tool' &&
      item.callId !== null &&
      item.callId === last.callId
    ) {
      coalesced[coalesced.length - 1] = mergeToolCall(last, item);
      continue;
    }
    coalesced.push(item);
    if (item.kind === 'assistant') {
      pendingAssistant = {
        base: item,
        markdownParts: [item.markdown],
        textParts: [item.text],
        status: item.status,
        title: item.title,
        spanId: item.spanId,
        payload: item.payload,
      };
    } else if (item.kind === 'thinking') {
      pendingThinking = {
        base: item,
        textParts: [item.text],
        status: item.status,
        title: item.title,
        spanId: item.spanId,
        payload: item.payload,
      };
    }
  }
  flushPending();
  return coalesced;
}

/**
 * A terminal turn cannot still be calling a tool. When the stream settled but
 * an end frame never arrived, the tool takes the turn's own terminal state so
 * the row never stays on "正在调用".
 */
export function settleStreamToolItems(
  items: readonly OarStreamDisplayItem[],
  status: OarStreamBadgeStatus | null,
): OarStreamDisplayItem[] {
  if (status === null || status === 'running') return [...items];
  // A usage limit ends the turn mid-call: the tool was stopped, it did not fail.
  const toolStatus = status === 'limited' ? 'cancelled' : status;
  return items.map((item) =>
    item.kind === 'tool' && (item.status === 'running' || item.status === 'streaming')
      ? { ...item, status: toolStatus }
      : item,
  );
}

function isStrictlyAscendingTail(prevSeq: number, incoming: readonly StreamRecord[]): boolean {
  let cursor = prevSeq;
  for (let index = 0; index < incoming.length; index += 1) {
    const seq = validSeq(incoming[index]?.globalSeq);
    if (seq === null || seq <= cursor) return false;
    cursor = seq;
  }
  return true;
}

export function mergeStreamRecords(
  existing: readonly StreamRecord[],
  incoming: readonly StreamRecord[],
): StreamRecord[] {
  if (incoming.length === 0 && existing.length > 0 && isStrictlyAscendingTail(0, existing)) {
    return [...existing];
  }
  if (existing.length > 0 && incoming.length > 0) {
    const lastExistingSeq = validSeq(existing[existing.length - 1]?.globalSeq);
    if (
      lastExistingSeq !== null &&
      isStrictlyAscendingTail(lastExistingSeq, incoming) &&
      isStrictlyAscendingTail(0, existing)
    ) {
      return [...existing, ...incoming];
    }
  }
  if (existing.length === 0 && incoming.length > 0 && isStrictlyAscendingTail(0, incoming)) {
    return [...incoming];
  }
  const byGlobalSeq = new Map<number, StreamRecord>();
  for (let index = 0; index < existing.length; index += 1) {
    const record = existing[index];
    const globalSeq = validSeq(record?.globalSeq);
    if (globalSeq !== null && record !== undefined) byGlobalSeq.set(globalSeq, record);
  }
  for (let index = 0; index < incoming.length; index += 1) {
    const record = incoming[index];
    const globalSeq = validSeq(record?.globalSeq);
    if (globalSeq !== null && record !== undefined) byGlobalSeq.set(globalSeq, record);
  }
  return [...byGlobalSeq.values()].sort(
    (a, b) =>
      a.globalSeq - b.globalSeq || a.runEpoch - b.runEpoch || a.oarSeq - b.oarSeq || a.at - b.at,
  );
}

export function nextStreamAfterSeq(input: {
  afterSeq?: number | null;
  latestGlobalSeq: number;
  records: readonly StreamRecord[];
}): number {
  const previous =
    typeof input.afterSeq === 'number' && Number.isInteger(input.afterSeq) && input.afterSeq > 0
      ? input.afterSeq
      : 0;
  const latest = validSeq(input.latestGlobalSeq) ?? 0;
  const highestRecord = input.records.reduce(
    (highest, record) => Math.max(highest, validSeq(record?.globalSeq) ?? 0),
    0,
  );
  if (highestRecord > 0) return Math.max(previous, highestRecord);
  return Math.max(previous, latest);
}
