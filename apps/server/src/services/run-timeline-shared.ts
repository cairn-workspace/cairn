import { createHash } from 'node:crypto';
import type { RawEvent } from '@botiverse/oar';
import { contextUsageOf, usageOf } from '@botiverse/oar/observe';
import {
  isChiefSideThreadId,
  RUN_TRACE_VALUE_CAP,
  type RunUsage,
  redactSecrets,
  type StreamRecord,
} from '@cairn/shared';
import { HttpError } from '../lib/errors.js';
import { messageText } from './conversation-page.js';
import type { RunTarget } from './run-target.js';
import {
  extractUsageFields,
  finiteNumber,
  firstNumberField,
  firstStringField,
  type PlainObject,
  plainObject,
  redactAndCapValue,
  redactAndClip,
  ZERO_RUN_USAGE,
} from './run-timeline.js';

export const LINE_MAX_CHARS = 400;
export const FIRST_LINE_MAX = 120;
export const WAIT_MIN_MS = 30_000;
export const TIMELINE_TOOLS_MAX = 8;
export const TIMELINE_WAITS_MAX = 5;
export const TIMELINE_DETOURS_MAX = 10;
export const TIMELINE_SLOWEST_MAX = 3;

export interface TimelineWait {
  kind: 'idle' | 'queue' | 'quota';
  ms: number;
  text: string;
  itemId?: string;
}

export interface TimelineDetour {
  kind: string;
  text: string;
  ms?: number;
  count?: number;
  itemId?: string;
}

export interface TimelineToolSpan {
  name: string;
  start: number;
  end: number | null;
  isError: boolean;
  itemId: string;
  repeatKey: string | null;
}

export interface ToolSummaryRow {
  name: string;
  calls: number;
  errors: number;
  durationMs: number;
  repeated: number;
}

export interface ToolRepeat {
  name: string;
  count: number;
  id: string;
}

export interface ToolSpanSummary {
  tools: ToolSummaryRow[];
  failedTools: { name: string; id: string }[];
  retriedTools: { name: string; itemId: string }[];
  repeats: ToolRepeat[];
}

/** Format an epoch millisecond timestamp as ISO-8601, or null when unset/non-positive. */
export function isoTimestamp(ms: number | null | undefined): string | null {
  return ms === null || ms === undefined || ms <= 0 ? null : new Date(ms).toISOString();
}

/** Redact secrets and clip a string to `max` Unicode code points with an ellipsis. */
export function clipText(text: string, max = LINE_MAX_CHARS): string {
  return redactAndClip(text, max);
}

/** Redact secrets recursively across any value and preserve its TypeScript type. */
export function redactValue<T>(value: T): T {
  return redactSecrets(value).value as T;
}

/** Cap a trace value to `RUN_TRACE_VALUE_CAP` when `cap` is true, redacting secrets either way. */
export function capRunValue(raw: unknown, cap: boolean): { value: unknown; cut: boolean } {
  return redactAndCapValue(raw, cap ? RUN_TRACE_VALUE_CAP : null);
}

/** Return the first non-empty line of `text`, clipped to `max` code points. */
export function firstLineOf(text: string, max = FIRST_LINE_MAX): string {
  const line = text.split('\n').find((l) => l.trim() !== '') ?? '';
  const chars = Array.from(line.trim());
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : chars.join('');
}

/** Redact secrets and return the first non-empty line of `text`. */
export function redactedFirstLine(text: string, max = FIRST_LINE_MAX): string {
  return firstLineOf(String(redactSecrets(text).value ?? ''), max);
}

/** Collapse whitespace runs into single spaces and trim. */
export function oneLineText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Format a millisecond duration into a compact human-readable string (e.g. `12s`, `2m 5s`). */
export function durationText(ms: number): string {
  const total = Math.max(1, Math.round(ms / 1000));
  if (total < 90) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
}

/** Convert an arbitrary value to a string, falling back to JSON serialization. */
export function previewText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** Extract trimmed plain text from a message content payload. */
export function textOfContent(content: unknown): string {
  return messageText(content).trim();
}

/** Parse a value that may already be a plain object or a JSON-encoded object string. */
export function parseJsonObject(raw: unknown): PlainObject | null {
  if (typeof raw !== 'string') return plainObject(raw);
  try {
    return plainObject(JSON.parse(raw));
  } catch {
    return null;
  }
}

/** Compute a SHA-256 hex digest of non-empty prompt parts after secret redaction. */
export function sha256OfParts(parts: readonly (string | null | undefined)[]): string | null {
  const joined = parts
    .map((part) => part?.trim() ?? '')
    .filter((part) => part !== '')
    .join('\n---\n');
  if (joined === '') return null;
  const redacted = String(redactSecrets(joined).value ?? '');
  return createHash('sha256').update(redacted).digest('hex');
}

/** Normalize MCP / localized tool name prefixes into a canonical short tool name. */
export function normalizeToolName(value: unknown): string {
  return typeof value === 'string'
    ? value
        .replace(/^使用\s+/, '')
        .replace(/^mcp__(?:acp_.+|cairn)__/, '')
        .replace(/^cairn\s*\/\s*/, '')
    : 'tool';
}

/** Extract a normalized tool name from a stream record payload. */
export function toolNameOfPayload(payload: PlainObject): string {
  const direct = firstStringField(payload, ['name', 'toolName', 'tool_name']);
  if (direct !== null) return normalizeToolName(direct);
  const tool = payload.tool;
  if (typeof tool === 'string') return normalizeToolName(tool);
  const toolObject = plainObject(tool);
  if (toolObject !== null) {
    const name = firstStringField(toolObject, ['name', 'toolName', 'tool_name']);
    if (name !== null) return normalizeToolName(name);
  }
  for (const key of ['toolCall', 'tool_call', 'call']) {
    const nested = plainObject(payload[key]);
    if (nested === null) continue;
    const name = firstStringField(nested, ['name', 'toolName', 'tool_name']);
    if (name !== null) return normalizeToolName(name);
  }
  return 'tool';
}

/** Extract tool call arguments from a stream record payload. */
export function toolArgumentsOfPayload(payload: PlainObject): unknown {
  for (const key of ['input', 'args', 'arguments', 'parameters']) {
    if (payload[key] !== undefined) return payload[key];
  }
  for (const key of ['toolCall', 'tool_call', 'call']) {
    const nested = plainObject(payload[key]);
    if (nested === null) continue;
    for (const argumentKey of ['input', 'args', 'arguments', 'parameters']) {
      if (nested[argumentKey] !== undefined) return nested[argumentKey];
    }
  }
  return null;
}

/** Extract tool call output (or error) from a stream record payload. */
export function toolOutputOfPayload(payload: PlainObject): unknown {
  const result = payload.result;
  const eventOutcome = result === 'ok' || result === 'failed';
  const keys = eventOutcome
    ? ['output', 'content', 'response']
    : ['output', 'content', 'response', 'result'];
  for (const key of keys) {
    if (payload[key] !== undefined) {
      const delta = payload.outputDelta ?? payload.output_delta;
      return typeof payload[key] === 'string' && typeof delta === 'string'
        ? `${payload[key]}${delta}`
        : payload[key];
    }
  }
  return payload.error ?? null;
}

/** Join question prompt strings from an ask-user-question payload array. */
export function extractQuestionsText(questions: unknown): string {
  if (!Array.isArray(questions)) return '';
  return questions
    .map((question) => {
      const object = plainObject(question);
      return object === null ? null : firstStringField(object, ['question', 'text', 'prompt']);
    })
    .filter((value): value is string => value !== null)
    .join('\n');
}

/** Accumulate raw token usage fields from a plain object into `into`. */
export function addUsageCounts(into: RunUsage, part: PlainObject): void {
  into.input += finiteNumber(part.input) ?? 0;
  into.output += finiteNumber(part.output) ?? 0;
  into.cacheRead += finiteNumber(part.cacheRead) ?? 0;
  into.cacheWrite += finiteNumber(part.cacheWrite) ?? 0;
}

/** Sum an array of `RunUsage` entries, keeping the max non-zero context peak/window. */
export function sumRunUsage(rows: readonly RunUsage[]): RunUsage {
  const total = rows.reduce(
    (sum, u) => ({
      input: sum.input + u.input,
      output: sum.output + u.output,
      cacheRead: sum.cacheRead + u.cacheRead,
      cacheWrite: sum.cacheWrite + u.cacheWrite,
      contextTokens: Math.max(sum.contextTokens ?? 0, u.contextTokens ?? 0),
      contextWindow: Math.max(sum.contextWindow ?? 0, u.contextWindow ?? 0),
    }),
    { ...ZERO_RUN_USAGE, contextTokens: 0, contextWindow: 0 },
  );
  return {
    input: total.input,
    output: total.output,
    cacheRead: total.cacheRead,
    cacheWrite: total.cacheWrite,
    ...(total.contextTokens !== undefined && total.contextTokens > 0
      ? { contextTokens: total.contextTokens }
      : {}),
    ...(total.contextWindow !== undefined && total.contextWindow > 0
      ? { contextWindow: total.contextWindow }
      : {}),
  };
}

/** Derive session usage and model directly from OAR raw events via `@botiverse/oar/observe`. */
export function extractOarSessionUsage(
  records: readonly RawEvent[],
  sessionId?: string,
): { usage: RunUsage | null; model: string | null } {
  const total = usageOf(records, sessionId).value.total;
  const context = contextUsageOf(records, sessionId).value;
  let model: string | null = null;
  for (const record of records) {
    if (sessionId !== undefined && record.sessionId !== sessionId) continue;
    if (record.kind === 'frame' && record.agentPath.length === 0) {
      for (const event of record.body.events) {
        if (event.kind === 'model' && typeof event.model === 'string') {
          model = event.model;
        }
      }
    }
  }

  const contextTokens =
    context !== null && context.tokens !== null && context.tokens > 0 ? context.tokens : null;
  const contextWindow =
    context !== null && context.contextWindow !== null && context.contextWindow > 0
      ? context.contextWindow
      : null;

  if (total === null && contextTokens === null && contextWindow === null) {
    return { usage: null, model };
  }

  return {
    usage: {
      input: total?.input ?? 0,
      output: total?.output ?? 0,
      cacheRead: total?.cacheRead ?? 0,
      cacheWrite: total?.cacheWrite ?? 0,
      ...(contextTokens !== null ? { contextTokens } : {}),
      ...(contextWindow !== null ? { contextWindow } : {}),
    },
    model,
  };
}

/** Extract cumulative, per-call, context, and model fields from a usage stream record. */
export function extractRecordUsage(record: StreamRecord): {
  cumulative: RunUsage | null;
  perCall: RunUsage | null;
  contextTokens: number | null;
  contextWindow: number | null;
  model: string | null;
} {
  const payload = plainObject(record.payload) ?? {};

  // Canonical OAR UsageReport: top-level total/tokens, context, and model.
  const topLevelTokens = plainObject(payload.total) ?? plainObject(payload.tokens);
  const topLevelContext = plainObject(payload.context);
  if (topLevelTokens !== null) {
    const contextTokens =
      topLevelContext === null
        ? null
        : firstNumberField(topLevelContext, ['tokens', 'used', 'contextTokens', 'context_tokens']);
    const contextWindow =
      topLevelContext === null
        ? null
        : firstNumberField(topLevelContext, ['contextWindow', 'context_window', 'size']);
    return {
      cumulative: extractUsageFields(topLevelTokens),
      perCall: null,
      contextTokens,
      contextWindow,
      model: firstStringField(payload, ['model', 'modelId', 'model_id']),
    };
  }

  // Legacy fallback for stored records with nested payload.usage / tokenUsage / modelUsage.
  let usage: PlainObject | null = null;
  for (const key of ['usage', 'tokenUsage', 'token_usage', 'modelUsage', 'model_usage']) {
    usage = plainObject(payload[key]);
    if (usage !== null) break;
  }
  const context = plainObject(usage?.context) ?? topLevelContext ?? null;
  const contextTokens =
    context === null
      ? null
      : firstNumberField(context, ['tokens', 'used', 'contextTokens', 'context_tokens']);
  const contextWindow =
    context === null
      ? null
      : firstNumberField(context, ['contextWindow', 'context_window', 'size']);
  const tokens = plainObject(usage?.total) ?? plainObject(usage?.tokens);
  const model =
    (usage === null ? null : firstStringField(usage, ['model'])) ??
    firstStringField(payload, ['model', 'modelId', 'model_id']);
  if (tokens !== null) {
    return {
      cumulative: extractUsageFields(tokens),
      perCall: null,
      contextTokens,
      contextWindow,
      model,
    };
  }
  return {
    cumulative: null,
    perCall: usage === null ? null : extractUsageFields(usage),
    contextTokens,
    contextWindow,
    model,
  };
}

/** Aggregate tool spans into sorted summary rows, failures, retries-after-failure, and repeats. */
export function summarizeToolSpans(spans: readonly TimelineToolSpan[]): ToolSpanSummary {
  const totals = new Map<string, { calls: number; errors: number; durationMs: number }>();
  const repeats = new Map<string, ToolRepeat>();
  const failedTools: { name: string; id: string }[] = [];
  const failedNames = new Set<string>();
  const retriedNames = new Set<string>();
  const retriedTools: { name: string; itemId: string }[] = [];

  for (const span of spans) {
    const total = totals.get(span.name) ?? { calls: 0, errors: 0, durationMs: 0 };
    total.calls += 1;
    if (span.isError) {
      total.errors += 1;
      failedTools.push({ name: span.name, id: span.itemId });
      failedNames.add(span.name);
    } else if (failedNames.has(span.name) && !retriedNames.has(span.name)) {
      retriedNames.add(span.name);
      retriedTools.push({ name: span.name, itemId: span.itemId });
    }
    if (span.end !== null) total.durationMs += Math.max(0, span.end - span.start);
    totals.set(span.name, total);

    if (span.repeatKey !== null) {
      const key = `${span.name}\u0000${span.repeatKey}`;
      const repeat = repeats.get(key) ?? { name: span.name, count: 0, id: span.itemId };
      repeat.count += 1;
      repeats.set(key, repeat);
    }
  }

  const repeatedCalls = [...repeats.values()].filter((repeat) => repeat.count >= 2);
  const repeatedByTool = new Map<string, number>();
  for (const repeat of repeatedCalls) {
    repeatedByTool.set(repeat.name, (repeatedByTool.get(repeat.name) ?? 0) + 1);
  }
  const tools = [...totals.entries()]
    .map(([name, total]) => ({
      name,
      calls: total.calls,
      errors: total.errors,
      durationMs: total.durationMs,
      repeated: repeatedByTool.get(name) ?? 0,
    }))
    .sort((a, b) => b.calls - a.calls || b.durationMs - a.durationMs);

  return { tools, failedTools, retriedTools, repeats: repeatedCalls };
}

/** Build the ordered list of timeline detours shared by trace and OAR summaries. */
export function collectTimelineDetours(input: {
  errorTexts: readonly { text: string; itemId?: string }[];
  failedTools: readonly { name: string; id: string }[];
  retries: number;
  retriedTools: readonly { name: string; itemId: string }[];
  repeats: readonly ToolRepeat[];
  extra?: readonly TimelineDetour[];
  waits: readonly TimelineWait[];
  maxWaitsInDetours: number;
  maxDetours?: number;
}): TimelineDetour[] {
  const detours: TimelineDetour[] = [];
  for (const err of input.errorTexts.slice(0, 2)) {
    detours.push({
      kind: 'error',
      text: `error: ${clipText(err.text, 200)}`,
      ...(err.itemId !== undefined ? { itemId: err.itemId } : {}),
    });
  }
  for (const failed of input.failedTools.slice(0, 3)) {
    detours.push({ kind: 'error', text: `tool ${failed.name} failed`, itemId: failed.id });
  }
  if (input.retries > 0) {
    detours.push({
      kind: 'retry',
      count: input.retries,
      text: `${input.retries} automatic retr${input.retries === 1 ? 'y' : 'ies'} recorded`,
    });
  }
  for (const retried of input.retriedTools) {
    detours.push({
      kind: 'retry',
      text: `retried tool ${retried.name} after it failed`,
      itemId: retried.itemId,
    });
  }
  for (const repeat of input.repeats.slice(0, 3)) {
    detours.push({
      kind: 'repeat',
      count: repeat.count,
      text: `called tool ${repeat.name} ${repeat.count} times with the same arguments`,
      itemId: repeat.id,
    });
  }
  if (input.extra !== undefined) detours.push(...input.extra);
  for (const wait of input.waits.slice(0, input.maxWaitsInDetours)) {
    detours.push({
      kind: 'wait',
      ms: wait.ms,
      text: wait.text,
      ...(wait.itemId !== undefined ? { itemId: wait.itemId } : {}),
    });
  }
  return detours.slice(0, input.maxDetours ?? TIMELINE_DETOURS_MAX);
}

/** Filter positive-duration spans, sort descending by `ms`, and take the top `limit`. */
export function rankSlowestSpans<T extends { ms: number }>(
  spans: readonly T[],
  limit = TIMELINE_SLOWEST_MAX,
): T[] {
  return spans
    .filter((span) => span.ms > 0)
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit);
}

/** Reject hidden Coordinator side threads (digest/memory/background) with HTTP 404. */
export function assertVisibleRunTarget(target: RunTarget, id: string): void {
  if ((target.kind === 'turn' || target.kind === 'thread') && isChiefSideThreadId(target.thread.id))
    throw new HttpError(404, `run ${id}`);
}
