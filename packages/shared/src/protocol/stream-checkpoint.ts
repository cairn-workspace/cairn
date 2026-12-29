import { z } from 'zod';
import { extractTokenUsageCounts, type TokenUsageCounts } from '../models/token-usage.js';
import { epochMs, recordId } from './common.js';

interface StreamCheckpointRecordLike {
  readonly globalSeq: number;
  readonly runEpoch: number;
  readonly at: number;
  readonly kind: string;
  readonly payload: unknown;
}

export const STREAM_VIEW_CHECKPOINT_STATE_VERSION = 1;

export const streamViewCheckpointSchema = z.object({
  sessionId: recordId,
  globalSeq: z.number().int().positive(),
  viewKind: z.enum(['coordinator', 'worker']),
  state: z.unknown(),
  createdAt: epochMs,
});
export type StreamViewCheckpoint = z.infer<typeof streamViewCheckpointSchema>;

export const streamViewCheckpointOpenToolSchema = z.object({
  callId: z.string().min(1),
  name: z.string().min(1).nullable(),
  startedSeq: z.number().int().positive(),
  startedAt: epochMs,
});
export type StreamViewCheckpointOpenTool = z.infer<typeof streamViewCheckpointOpenToolSchema>;

export const streamViewCheckpointUsageSchema = z.object({
  input: z.number().int().min(0),
  output: z.number().int().min(0),
  cacheRead: z.number().int().min(0),
  cacheWrite: z.number().int().min(0),
  contextTokens: z.number().int().min(0).nullable(),
  contextWindow: z.number().int().min(0).nullable(),
});
export type StreamViewCheckpointUsage = z.infer<typeof streamViewCheckpointUsageSchema>;

export const streamViewCheckpointTerminalStatusSchema = z.enum([
  'completed',
  'failed',
  'rate_limited',
]);
export type StreamViewCheckpointTerminalStatus = z.infer<
  typeof streamViewCheckpointTerminalStatusSchema
>;

export const streamViewCheckpointStateSchema = z.object({
  v: z.literal(STREAM_VIEW_CHECKPOINT_STATE_VERSION),
  viewKind: z.enum(['coordinator', 'worker']),
  foldedThroughSeq: z.number().int().positive(),
  recordCount: z.number().int().positive(),
  lastRunEpoch: z.number().int().positive(),
  lastRecordAt: epochMs,
  kindCounts: z.record(z.string(), z.number().int().min(0)),
  usage: streamViewCheckpointUsageSchema,
  models: z.array(z.string().min(1)),
  openToolCalls: z.array(streamViewCheckpointOpenToolSchema),
  lastLifecycleState: z.string().min(1).nullable(),
  lastTerminalStatus: streamViewCheckpointTerminalStatusSchema.nullable(),
});
export type StreamViewCheckpointState = z.infer<typeof streamViewCheckpointStateSchema>;

const MAX_CHECKPOINT_OPEN_TOOLS = 256;
const MAX_CHECKPOINT_MODELS = 64;

export interface StreamViewCheckpointAccumulator {
  foldedThroughSeq: number;
  recordCount: number;
  lastRunEpoch: number;
  lastRecordAt: number;
  kindCounts: Record<string, number>;
  usage: StreamViewCheckpointUsage;
  cumulativeUsageScopes: Map<string, TokenUsageCounts>;
  models: string[];
  modelSet: Set<string>;
  openToolCalls: Map<string, StreamViewCheckpointOpenTool>;
  lastLifecycleState: string | null;
  lastTerminalStatus: StreamViewCheckpointTerminalStatus | null;
}

export function createStreamViewCheckpointAccumulator(): StreamViewCheckpointAccumulator {
  return {
    foldedThroughSeq: 0,
    recordCount: 0,
    lastRunEpoch: 0,
    lastRecordAt: 0,
    kindCounts: {},
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      contextTokens: null,
      contextWindow: null,
    },
    cumulativeUsageScopes: new Map(),
    models: [],
    modelSet: new Set(),
    openToolCalls: new Map(),
    lastLifecycleState: null,
    lastTerminalStatus: null,
  };
}

function checkpointPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function checkpointNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function checkpointFirstString(
  object: Record<string, unknown>,
  keys: readonly string[],
): string | null {
  for (const key of keys) {
    const value = checkpointNonEmptyString(object[key]);
    if (value !== null) return value;
  }
  return null;
}

function checkpointClampSafeInt(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}

function checkpointAddSafeInt(current: number, delta: number): number {
  const safeCurrent = checkpointClampSafeInt(current);
  const safeDelta = checkpointClampSafeInt(delta);
  return safeCurrent >= Number.MAX_SAFE_INTEGER - safeDelta
    ? Number.MAX_SAFE_INTEGER
    : safeCurrent + safeDelta;
}

function checkpointNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value));
}

function checkpointFirstNonNegInt(
  object: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const value = checkpointNonNegInt(object[key]);
    if (value !== null) return value;
  }
  return null;
}

function checkpointRecordModel(acc: StreamViewCheckpointAccumulator, raw: unknown): void {
  const model = checkpointNonEmptyString(raw);
  if (model === null || acc.modelSet.has(model)) return;
  if (acc.models.length >= MAX_CHECKPOINT_MODELS) return;
  acc.modelSet.add(model);
  acc.models.push(model);
}

function checkpointToolNameOf(payload: Record<string, unknown>): string | null {
  const direct = checkpointFirstString(payload, ['name', 'toolName', 'tool_name']);
  if (direct !== null) return direct;
  const tool = payload.tool;
  if (typeof tool === 'string') return checkpointNonEmptyString(tool);
  const toolObj = checkpointPlainObject(tool);
  if (toolObj !== null) return checkpointFirstString(toolObj, ['name', 'toolName', 'tool_name']);
  for (const key of ['toolCall', 'tool_call', 'call']) {
    const nested = checkpointPlainObject(payload[key]);
    if (nested !== null) {
      const name = checkpointFirstString(nested, ['name', 'toolName', 'tool_name']);
      if (name !== null) return name;
    }
  }
  return checkpointFirstString(payload, ['title']);
}

function checkpointToolHasOutput(payload: Record<string, unknown>): boolean {
  const containers: Array<Record<string, unknown>> = [payload];
  for (const key of ['toolResult', 'tool_result', 'toolCall', 'tool_call', 'call']) {
    const nested = checkpointPlainObject(payload[key]);
    if (nested !== null) containers.push(nested);
  }
  const result = payload.result;
  const resultIsSentinel = result === 'ok' || result === 'failed';
  for (const container of containers) {
    for (const key of ['output', 'content', 'response']) {
      if (container[key] !== undefined) return true;
    }
    if (!resultIsSentinel && container.result !== undefined) return true;
    for (const key of ['outputDelta', 'output_delta']) {
      if (container[key] !== undefined) return true;
    }
  }
  return false;
}

function checkpointToolIsEnded(payload: Record<string, unknown>): boolean {
  const rawStatus = checkpointFirstString(payload, ['status', 'state', 'outcome', 'phase']);
  if (rawStatus !== null) {
    const lower = rawStatus.toLowerCase();
    if (
      [
        'complete',
        'completed',
        'success',
        'succeeded',
        'done',
        'error',
        'errored',
        'failure',
        'failed',
        'cancelled',
        'canceled',
        'aborted',
        'stopped',
      ].includes(lower)
    ) {
      return true;
    }
  }
  if (payload.isError === true || payload.is_error === true) return true;
  if (payload.result === 'failed' || payload.result === 'ok') return true;
  const exitCode = payload.exitCode ?? payload.exit_code;
  if (typeof exitCode === 'number' && Number.isFinite(exitCode) && exitCode !== 0) return true;
  const error = payload.error;
  if (error !== undefined && error !== null && error !== false && error !== '') return true;

  const eventKind = checkpointFirstString(payload, ['kind', 'type']);
  if (eventKind === 'tool_call_ended') return true;
  const stage = checkpointFirstString(payload, ['stage'])?.toLowerCase() ?? null;
  if (stage === 'ended') return true;

  const isStartedOrRunningStage =
    stage === 'started' ||
    stage === 'running' ||
    stage === 'progress' ||
    stage === 'input' ||
    stage === 'input_delta';
  if (!eventKind?.startsWith('tool_call_') && !isStartedOrRunningStage) {
    if (checkpointToolHasOutput(payload)) return true;
    for (const key of ['endedAt', 'ended_at', 'finishedAt', 'finished_at', 'completedAt']) {
      if (payload[key] !== undefined) return true;
    }
  }
  return false;
}

function checkpointTerminalStatusValue(value: unknown): StreamViewCheckpointTerminalStatus | null {
  const raw = checkpointNonEmptyString(value)?.toLowerCase();
  if (raw === undefined) return null;
  if (raw === 'completed' || raw === 'complete' || raw === 'done') return 'completed';
  if (raw === 'failed' || raw === 'failure' || raw === 'error') return 'failed';
  if (raw === 'rate_limited' || raw === 'rate-limited' || raw === 'ratelimited') {
    return 'rate_limited';
  }
  return null;
}

function checkpointTerminalStatusOf(
  payload: Record<string, unknown>,
): StreamViewCheckpointTerminalStatus | null {
  const keys = ['status', 'state', 'outcome', 'phase', 'failure', 'code'] as const;
  for (const key of keys) {
    const found = checkpointTerminalStatusValue(payload[key]);
    if (found !== null) return found;
  }
  const nested = checkpointPlainObject(payload.outcome);
  if (nested !== null) {
    for (const key of keys) {
      const found = checkpointTerminalStatusValue(nested[key]);
      if (found !== null) return found;
    }
  }
  return null;
}

export function foldStreamViewCheckpointRecord(
  acc: StreamViewCheckpointAccumulator,
  record: StreamCheckpointRecordLike,
): void {
  acc.foldedThroughSeq = record.globalSeq;
  acc.recordCount += 1;
  acc.lastRunEpoch = record.runEpoch;
  acc.lastRecordAt = record.at;
  acc.kindCounts[record.kind] = (acc.kindCounts[record.kind] ?? 0) + 1;

  const payload = checkpointPlainObject(record.payload);
  if (payload === null) return;

  if (record.kind === 'tool') {
    const callId = checkpointFirstString(payload, [
      'callId',
      'call_id',
      'toolCallId',
      'tool_call_id',
      'id',
    ]);
    if (callId !== null) {
      if (checkpointToolIsEnded(payload)) {
        acc.openToolCalls.delete(callId);
      } else {
        const name = checkpointToolNameOf(payload);
        const existing = acc.openToolCalls.get(callId);
        if (existing !== undefined) {
          if (existing.name === null && name !== null) {
            acc.openToolCalls.set(callId, { ...existing, name });
          }
        } else {
          if (acc.openToolCalls.size >= MAX_CHECKPOINT_OPEN_TOOLS) {
            const oldestKey = acc.openToolCalls.keys().next().value;
            if (oldestKey !== undefined) acc.openToolCalls.delete(oldestKey);
          }
          acc.openToolCalls.set(callId, {
            callId,
            name,
            startedSeq: record.globalSeq,
            startedAt: record.at,
          });
        }
      }
    }
    return;
  }

  if (record.kind === 'usage') {
    let usageObj: Record<string, unknown> | null = null;
    for (const key of ['usage', 'tokenUsage', 'token_usage', 'modelUsage', 'model_usage']) {
      usageObj = checkpointPlainObject(payload[key]);
      if (usageObj !== null) break;
    }
    const contextObj =
      checkpointPlainObject(usageObj?.context) ??
      checkpointPlainObject(payload.context) ??
      checkpointPlainObject(payload.contextUsage) ??
      checkpointPlainObject(payload.context_usage);
    const ctxTokens =
      contextObj !== null
        ? checkpointFirstNonNegInt(contextObj, [
            'tokens',
            'used',
            'contextTokens',
            'context_tokens',
          ])
        : ((usageObj === null
            ? null
            : checkpointFirstNonNegInt(usageObj, ['used', 'contextTokens', 'context_tokens'])) ??
          checkpointFirstNonNegInt(payload, ['used', 'contextTokens', 'context_tokens']));
    if (ctxTokens !== null) {
      acc.usage.contextTokens = Math.min(
        Number.MAX_SAFE_INTEGER,
        Math.max(acc.usage.contextTokens ?? 0, ctxTokens),
      );
    }
    const ctxWindow =
      contextObj !== null
        ? checkpointFirstNonNegInt(contextObj, ['contextWindow', 'context_window', 'size'])
        : ((usageObj === null
            ? null
            : checkpointFirstNonNegInt(usageObj, ['contextWindow', 'context_window', 'size'])) ??
          checkpointFirstNonNegInt(payload, ['contextWindow', 'context_window', 'size']));
    if (ctxWindow !== null) {
      acc.usage.contextWindow = Math.min(
        Number.MAX_SAFE_INTEGER,
        Math.max(acc.usage.contextWindow ?? 0, ctxWindow),
      );
    }
    const model =
      (usageObj === null ? null : checkpointFirstString(usageObj, ['model'])) ??
      checkpointFirstString(payload, ['model', 'modelId', 'model_id']);
    checkpointRecordModel(acc, model);

    const cumulativeTokensObj = checkpointPlainObject(usageObj?.tokens);
    if (cumulativeTokensObj !== null) {
      const total = extractTokenUsageCounts(cumulativeTokensObj);
      if (total !== null) {
        const runtimeSessionId =
          typeof payload.runtimeSessionId === 'string' ? payload.runtimeSessionId : '';
        const agentPath = Array.isArray(payload.agentPath) ? payload.agentPath.join('/') : '';
        const scopeKey = `${record.runEpoch}:${runtimeSessionId}:${agentPath}`;
        const prev = acc.cumulativeUsageScopes.get(scopeKey) ?? {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
        };
        acc.usage.input = checkpointAddSafeInt(
          acc.usage.input,
          total.input >= prev.input ? total.input - prev.input : total.input,
        );
        acc.usage.output = checkpointAddSafeInt(
          acc.usage.output,
          total.output >= prev.output ? total.output - prev.output : total.output,
        );
        acc.usage.cacheRead = checkpointAddSafeInt(
          acc.usage.cacheRead,
          total.cacheRead >= prev.cacheRead ? total.cacheRead - prev.cacheRead : total.cacheRead,
        );
        acc.usage.cacheWrite = checkpointAddSafeInt(
          acc.usage.cacheWrite,
          total.cacheWrite >= prev.cacheWrite
            ? total.cacheWrite - prev.cacheWrite
            : total.cacheWrite,
        );
        acc.cumulativeUsageScopes.set(scopeKey, total);
      }
    } else {
      const perCall = extractTokenUsageCounts(usageObj ?? payload);
      if (perCall !== null) {
        acc.usage.input = checkpointAddSafeInt(acc.usage.input, perCall.input);
        acc.usage.output = checkpointAddSafeInt(acc.usage.output, perCall.output);
        acc.usage.cacheRead = checkpointAddSafeInt(acc.usage.cacheRead, perCall.cacheRead);
        acc.usage.cacheWrite = checkpointAddSafeInt(acc.usage.cacheWrite, perCall.cacheWrite);
      }
    }
    return;
  }

  if (record.kind === 'lifecycle') {
    if (payload.event === 'model') {
      checkpointRecordModel(acc, payload.model);
    }
    const state = checkpointFirstString(payload, [
      'state',
      'status',
      'lifecycle',
      'event',
      'to',
      'kind',
      'type',
    ]);
    if (state !== null) acc.lastLifecycleState = state;
  }

  if (record.kind === 'lifecycle' || record.kind === 'error') {
    const terminal = checkpointTerminalStatusOf(payload);
    if (terminal !== null) acc.lastTerminalStatus = terminal;
  }
}

export function snapshotStreamViewCheckpointState(
  acc: StreamViewCheckpointAccumulator,
  viewKind: StreamViewCheckpoint['viewKind'],
): StreamViewCheckpointState {
  return streamViewCheckpointStateSchema.parse({
    v: STREAM_VIEW_CHECKPOINT_STATE_VERSION,
    viewKind,
    foldedThroughSeq: acc.foldedThroughSeq,
    recordCount: acc.recordCount,
    lastRunEpoch: acc.lastRunEpoch,
    lastRecordAt: acc.lastRecordAt,
    kindCounts: { ...acc.kindCounts },
    usage: { ...acc.usage },
    models: [...acc.models],
    openToolCalls: [...acc.openToolCalls.values()].map((tool) => ({ ...tool })),
    lastLifecycleState: acc.lastLifecycleState,
    lastTerminalStatus: acc.lastTerminalStatus,
  });
}

export function materializeStreamViewCheckpointState(
  records: readonly StreamCheckpointRecordLike[],
  viewKind: StreamViewCheckpoint['viewKind'],
): StreamViewCheckpointState | null {
  if (records.length === 0) return null;
  const acc = createStreamViewCheckpointAccumulator();
  for (const record of records) {
    foldStreamViewCheckpointRecord(acc, record);
  }
  return snapshotStreamViewCheckpointState(acc, viewKind);
}
