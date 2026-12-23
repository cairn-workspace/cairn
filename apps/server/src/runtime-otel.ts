import {
  dropMailFence,
  isMailWakeText,
  MAIL_EVENT_LINE_PREFIX,
  mailFenceBlock,
  redactSecrets,
  type StreamRecord,
} from '@cairn/shared';
import {
  chatAttributes,
  executeToolAttributes,
  GENAI_OPERATION,
  LANGFUSE_ATTR,
  langfuseEnvironmentAttributes,
  langfuseTraceAttributes,
  type OtelObservation,
  observationAttributes,
  otelEnvironment,
  otelErrorMessage,
  otelResourceAttributes,
  runtimeBuildAttributes,
  type TokenCounts,
} from '@cairn/shared/genai-conventions';
import {
  type CairnSpan,
  createTracingPool,
  type OtlpTarget,
  otelConfigEnv,
  otelJsonText,
  otlpRootSpanIdOfBuild,
  otlpStepSpanIdOfBuild,
  otlpTraceIdOfBuild,
  otlpTraceIdOfStep,
  parseOtlpTarget,
} from '@cairn/shared/otel';
import type { PromptCacheAuditEntry } from '@cairn/shared/prompt-cache-audit';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from './db/client.js';
import { build, coordinatorInput, todo } from './db/schema.js';
import {
  extractRecordUsage,
  toolArgumentsOfPayload,
  toolOutputOfPayload,
} from './services/oar/run-timeline-shared.js';

const OTEL_HEALTH_TIMEOUT_MS = 3_000;

const SCOPE = 'cairn.server';
const tracings = createTracingPool(SCOPE);
let sealed = false;
let droppedAfterSeal = 0;

function runtimeTarget(env: NodeJS.ProcessEnv): OtlpTarget | null {
  try {
    return parseOtlpTarget(otelConfigEnv(env));
  } catch {
    return null;
  }
}

function push(target: OtlpTarget, env: NodeJS.ProcessEnv, spans: CairnSpan[]): void {
  if (spans.length === 0) return;
  if (sealed) {
    droppedAfterSeal += spans.length;
    return;
  }
  const environment = otelEnvironment(otelConfigEnv(env));
  tracings.get(target, otelResourceAttributes(environment), environment).record(spans);
}

export async function flushRuntimeOtel(): Promise<void> {
  await tracings.forceFlush();
}

export async function shutdownRuntimeOtel(): Promise<void> {
  await tracings.shutdown();
}

export async function sealRuntimeOtel(): Promise<void> {
  sealed = true;
  await shutdownRuntimeOtel();
}

export function spansDroppedBySeal(): number {
  return droppedAfterSeal;
}

const MAIL_PROVENANCE = /provenance=(mail:[A-Za-z0-9_-]+)/;
const MAIL_IDS = new RegExp(
  `${MAIL_EVENT_LINE_PREFIX}([^，\\s]+)，账户 ([^，\\s]+)，外部编号 ([^，\\s]+)，规则 ([^。\\n]+)。`,
);

function decodeObservation(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function collectText(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out);
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const item of Object.values(value as Record<string, unknown>)) collectText(item, out);
  }
}

function observationTexts(value: unknown): string[] {
  const texts: string[] = [];
  collectText(decodeObservation(value), texts);
  return texts;
}

function mailTurnTelemetry(
  input: unknown,
  output: unknown,
): {
  provenance: string;
  eventId?: string;
  accountId?: string;
  externalId?: string;
  rule?: string;
  promptChars: number;
  excerptChars: number;
  replyChars: number;
} | null {
  const texts = observationTexts(input);
  const joined = texts.join('\n');
  const provenance = MAIL_PROVENANCE.exec(joined)?.[1];
  if (provenance === undefined && !texts.some((text) => isMailWakeText(text))) return null;
  const ids = MAIL_IDS.exec(joined);
  const fence =
    texts.map((text) => mailFenceBlock(text)).find((block) => block !== null) ??
    mailFenceBlock(joined);
  const reply = observationTexts(output).join('');
  return {
    provenance: provenance ?? 'mail:',
    ...(ids?.[1] === undefined ? {} : { eventId: ids[1] }),
    ...(ids?.[2] === undefined ? {} : { accountId: ids[2] }),
    ...(ids?.[3] === undefined ? {} : { externalId: ids[3] }),
    ...(ids?.[4] === undefined ? {} : { rule: ids[4] }),
    promptChars: dropMailFence(joined).length,
    excerptChars: fence?.length ?? 0,
    replyChars: reply.length,
  };
}

function redactMailObservation(observation: OtelObservation): OtelObservation {
  const mail = mailTurnTelemetry(observation.input, observation.output);
  if (mail === null) return observation;
  return { input: mail, output: { replyChars: mail.replyChars } };
}

export type LangfuseScoreName = 'user_interrupt' | 'turn_retry' | 'turn_completed';

export interface LangfuseScoreInput {
  traceId: string;
  name: LangfuseScoreName;
  value: number;
  comment?: string;
}

function langfuseScoresTarget(
  env: NodeJS.ProcessEnv,
): { url: string; authorization?: string } | null {
  const resolved = otelConfigEnv(env);
  let target: OtlpTarget | null = null;
  try {
    target = parseOtlpTarget(
      resolved.CAIRN_OTEL_ENDPOINT !== undefined
        ? resolved
        : {
            ...(resolved.OTEL_EXPORTER_OTLP_ENDPOINT !== undefined
              ? { CAIRN_OTEL_ENDPOINT: resolved.OTEL_EXPORTER_OTLP_ENDPOINT }
              : {}),
            ...(resolved.OTEL_EXPORTER_OTLP_HEADERS !== undefined
              ? { CAIRN_OTEL_HEADERS: resolved.OTEL_EXPORTER_OTLP_HEADERS }
              : {}),
          },
    );
  } catch {
    return null;
  }
  if (target === null) return null;
  const pathname = target.url.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith('/api/public/otel/v1/traces')) return null;
  const basePath = pathname.slice(0, -'/api/public/otel/v1/traces'.length);
  const url = `${target.url.origin}${basePath}/api/public/scores`;
  return target.headers.authorization !== undefined
    ? { url, authorization: target.headers.authorization }
    : { url };
}

/** Fire-and-forget Langfuse score POST derived from OTLP endpoint config. */
export function emitLangfuseScore(
  score: LangfuseScoreInput,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const target = langfuseScoresTarget(env);
  if (target === null) return;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (target.authorization !== undefined) headers.Authorization = target.authorization;
  void fetch(target.url, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      traceId: score.traceId,
      name: score.name,
      value: score.value,
      dataType: 'NUMERIC',
      ...(score.comment !== undefined
        ? { comment: String(redactSecrets(score.comment).value) }
        : {}),
    }),
    signal: AbortSignal.timeout(OTEL_HEALTH_TIMEOUT_MS),
  }).catch(() => {});
}

export function emitRuntimeStepSpan(
  db: Db,
  stepId: string,
  env: NodeJS.ProcessEnv = process.env,
  observation: OtelObservation = {},
): void {
  const target = runtimeTarget(env);
  if (target === null) return;
  const input = db
    .select({ threadId: coordinatorInput.threadId, createdAt: coordinatorInput.createdAt })
    .from(coordinatorInput)
    .where(and(eq(coordinatorInput.stepId, stepId), eq(coordinatorInput.kind, 'initial')))
    .orderBy(desc(coordinatorInput.createdAt), desc(coordinatorInput.id))
    .limit(1)
    .get();
  if (input === undefined) return;
  const redactedObservation = redactMailObservation(observation);
  const start = input.createdAt;
  const end = Math.max(start, Date.now());
  const environment = otelEnvironment(otelConfigEnv(env));
  const span: CairnSpan = {
    traceId: otlpTraceIdOfStep({ kind: 'chief', buildId: input.threadId, stepId }),
    spanId: otlpStepSpanIdOfBuild(input.threadId, stepId),
    name: GENAI_OPERATION.invokeAgent,
    kind: 'internal',
    startMs: start,
    endMs: end,
    attributes: {
      'cairn.thread_id': input.threadId,
      'cairn.step_id': stepId,
      'cairn.turn.kind': 'chief',
      [LANGFUSE_ATTR.sessionId]: input.threadId,
      ...observationAttributes(redactedObservation),
      ...langfuseTraceAttributes({
        name: 'coordinator-turn',
        sessionId: input.threadId,
        tags: ['cairn', 'coordinator-turn'],
        environment,
      }),
    },
  };
  push(target, env, redactSecrets([span]).value as CairnSpan[]);
}

export function emitRuntimeBuildSpan(
  db: Db,
  buildId: string,
  outcome: 'done' | 'failed' | 'cancelled',
  env: NodeJS.ProcessEnv = process.env,
): void {
  const target = runtimeTarget(env);
  if (target === null) return;
  const row = db.select().from(build).where(eq(build.id, buildId)).get();
  if (!row) return;
  const todoRow = db.select().from(todo).where(eq(todo.id, row.todoId)).get();
  const errorMessage = outcome === 'done' ? undefined : otelErrorMessage(row.errorMessage);
  const start = row.createdAt;
  const end = Math.max(start, Date.now());
  push(target, env, [
    {
      traceId: otlpTraceIdOfBuild(row.id),
      spanId: otlpRootSpanIdOfBuild(row.id),
      name: GENAI_OPERATION.invokeAgent,
      kind: 'internal',
      startMs: start,
      endMs: end,
      attributes: {
        ...runtimeBuildAttributes({
          buildId: row.id,
          todoId: row.todoId,
          errorMessage,
          baseSha: row.baseSha,
          harnessHash: row.harnessHash,
          agentName: todoRow?.title,
        }),
        ...langfuseTraceAttributes({
          name: 'build',
          sessionId: row.todoId,
          tags: ['cairn', 'build'],
          environment: otelEnvironment(otelConfigEnv(env)),
        }),
      },
      ...(outcome === 'done' ? {} : { error: errorMessage ?? outcome }),
    },
  ]);
}

export type CoordinatorTurnSpanRecord =
  | {
      kind: 'chat';
      input?: unknown;
      output?: unknown;
      at: number;
      endAt: number;
      firstTokenAt?: number;
      provider: string;
      model: string;
      responseModel?: string;
      finishReason?: string;
      rawFinishReason?: string;
      usage: TokenCounts;
      costUsd?: number;
      errorMessage?: string;
      cacheAudit?: PromptCacheAuditEntry;
    }
  | {
      kind: 'tool';
      id: string;
      name: string;
      arguments: unknown;
      result: unknown;
      isError: boolean;
      startAt: number;
      endAt: number;
    }
  | {
      kind: 'setup';
      name: string;
      startAt: number;
      endAt: number;
      maxEventLoopDelayMs?: number;
    };

export function emitCoordinatorTurnSpans(
  turn: {
    threadId: string;
    stepId: string;
    provider: string;
    model: string;
    redactText?: boolean;
  },
  records: readonly CoordinatorTurnSpanRecord[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  const target = runtimeTarget(env);
  if (target === null || records.length === 0) return;
  const environment = otelEnvironment(otelConfigEnv(env));
  const mail =
    turn.redactText === true ||
    records.some(
      (record) => record.kind === 'chat' && mailTurnTelemetry(record.input, record.output) !== null,
    );
  const parent = {
    traceId: otlpTraceIdOfStep({ kind: 'chief', buildId: turn.threadId, stepId: turn.stepId }),
    spanId: otlpStepSpanIdOfBuild(turn.threadId, turn.stepId),
  };
  const spans: CairnSpan[] = records.map((record): CairnSpan => {
    if (record.kind === 'chat') {
      const observation = mail
        ? redactMailObservation({ input: record.input, output: record.output })
        : record;
      return {
        parent,
        name: `chat ${record.model}`.trim(),
        kind: 'client',
        startMs: record.at,
        endMs: record.endAt,
        attributes: {
          ...observationAttributes(observation),
          ...(record.firstTokenAt === undefined
            ? {}
            : { [LANGFUSE_ATTR.completionStartTime]: new Date(record.firstTokenAt).toISOString() }),
          ...chatAttributes(
            {
              provider: record.provider,
              model: record.model,
              ...(record.responseModel !== undefined
                ? { responseModel: record.responseModel }
                : {}),
              ...(record.finishReason !== undefined ? { finishReason: record.finishReason } : {}),
              ...(record.rawFinishReason !== undefined
                ? { rawFinishReason: record.rawFinishReason }
                : {}),
              usage: record.usage,
              ...(record.costUsd !== undefined ? { costUsd: record.costUsd } : {}),
            },
            { provider: turn.provider, model: turn.model },
          ),
          ...(record.cacheAudit === undefined
            ? {}
            : {
                'cairn.cache.reason': record.cacheAudit.reason,
                'cairn.cache.expected_warm': record.cacheAudit.expectedWarm,
                'cairn.cache.unexpected_miss': record.cacheAudit.unexpectedMiss,
                'cairn.cache.hit_rate': record.cacheAudit.hitRate,
                'cairn.cache.changed_layers': record.cacheAudit.changedLayers.join(','),
              }),
          ...langfuseEnvironmentAttributes(environment),
        },
        ...(record.finishReason === 'error'
          ? {
              error: mail ? 'mail turn error' : (otelErrorMessage(record.errorMessage) ?? 'error'),
            }
          : {}),
      };
    }
    if (record.kind === 'setup') {
      return {
        parent,
        name: `setup ${record.name}`,
        kind: 'internal',
        startMs: record.startAt,
        endMs: Math.max(record.startAt, record.endAt),
        attributes: {
          ...(record.maxEventLoopDelayMs === undefined
            ? {}
            : { 'cairn.event_loop.max_delay_ms': record.maxEventLoopDelayMs }),
          ...langfuseEnvironmentAttributes(environment),
        },
      };
    }
    const argumentText = otelJsonText(record.arguments);
    const resultText = otelJsonText(record.result);
    return {
      parent,
      name: `execute_tool ${record.name}`,
      kind: 'internal',
      startMs: record.startAt,
      endMs: Math.max(record.startAt, record.endAt),
      attributes: {
        ...executeToolAttributes({
          name: record.name,
          callId: record.id,
          arguments: mail ? JSON.stringify({ chars: argumentText.length }) : argumentText,
          result: mail ? JSON.stringify({ chars: resultText.length }) : resultText,
        }),
        ...langfuseEnvironmentAttributes(environment),
      },
      ...(record.isError ? { error: 'tool error' } : {}),
    };
  });
  push(target, env, redactSecrets(spans).value as CairnSpan[]);
}

export function emitSummaryCallSpan(
  call: {
    threadId?: string;
    stepId?: string;
    stage: string;
    provider: string;
    model: string;
    startMs: number;
    endMs: number;
    finishReason?: string;
    usage?: TokenCounts;
    costUsd?: number;
    errorMessage?: string;
    errorClass?: string;
    diagnostics?: string;
    httpStatus?: number;
  },
  env: NodeJS.ProcessEnv = process.env,
): void {
  const target = runtimeTarget(env);
  if (target === null) return;
  const inTurn = call.threadId !== undefined && call.stepId !== undefined;
  const traceId = inTurn
    ? otlpTraceIdOfStep({ kind: 'chief', buildId: call.threadId ?? '', stepId: call.stepId ?? '' })
    : otlpTraceIdOfBuild(call.threadId ?? 'coordinator');
  push(target, env, [
    {
      ...(inTurn
        ? {
            parent: {
              traceId,
              spanId: otlpStepSpanIdOfBuild(call.threadId ?? '', call.stepId ?? ''),
            },
          }
        : { traceId }),
      name: `summary ${call.stage}`,
      kind: 'client',
      startMs: call.startMs,
      endMs: call.endMs,
      attributes: {
        ...chatAttributes(call, call),
        ...(call.threadId === undefined
          ? {}
          : { 'cairn.thread_id': call.threadId, [LANGFUSE_ATTR.sessionId]: call.threadId }),
        ...(call.stepId === undefined ? {} : { 'cairn.step_id': call.stepId }),
        'cairn.compaction.stage': call.stage,
        ...(call.errorClass === undefined ? {} : { 'error.type': call.errorClass }),
        ...(call.diagnostics === undefined
          ? {}
          : { 'cairn.provider.diagnostics': call.diagnostics }),
        ...(call.httpStatus === undefined ? {} : { 'http.response.status_code': call.httpStatus }),
        ...langfuseEnvironmentAttributes(otelEnvironment(otelConfigEnv(env))),
      },
      ...(call.errorMessage === undefined ? {} : { error: call.errorMessage }),
    },
  ]);
}

export function emitCompactionSpan(
  failure: {
    stage: string;
    startAt?: number | undefined;
    errorClass?: string;
    message?: string;
    count?: number;
    threadId?: string | undefined;
    stepId?: string | undefined;
  },
  env: NodeJS.ProcessEnv = process.env,
): void {
  const target = runtimeTarget(env);
  if (target === null) return;
  const environment = otelEnvironment(otelConfigEnv(env));
  const now = Date.now();
  const inTurn = failure.threadId !== undefined && failure.stepId !== undefined;
  const traceId = inTurn
    ? otlpTraceIdOfStep({
        kind: 'chief',
        buildId: failure.threadId ?? '',
        stepId: failure.stepId ?? '',
      })
    : otlpTraceIdOfBuild(failure.threadId ?? 'coordinator');
  const span: CairnSpan = {
    ...(inTurn
      ? {
          parent: {
            traceId,
            spanId: otlpStepSpanIdOfBuild(failure.threadId ?? '', failure.stepId ?? ''),
          },
        }
      : { traceId }),
    name: `compaction ${failure.stage}`,
    kind: 'internal',
    startMs: failure.startAt ?? now,
    endMs: now,
    attributes: {
      'cairn.compaction.stage': failure.stage,
      'cairn.compaction.failure_count': failure.count,
      'error.type': failure.errorClass,
      ...langfuseEnvironmentAttributes(environment),
    },
    ...(failure.message === undefined ? {} : { error: failure.message }),
  };
  push(target, env, redactSecrets([span]).value as CairnSpan[]);
}

export interface OarWorkerSessionSpanInput {
  readonly sessionId: string;
  readonly teamId: string;
  readonly projectId: string | null;
  readonly parentChiefThreadId: string | null;
  readonly runtime: string;
  readonly status: string;
  readonly model?: string | null;
  readonly prompt?: string | null;
  readonly createdAt: number;
  readonly endedAt: number;
  readonly errorMessage?: string | null;
  readonly records: readonly StreamRecord[];
}

function splitProviderAndModel(
  rawModel: string | null | undefined,
  runtime: string,
): {
  provider: string;
  model: string;
} {
  const trimmed = (rawModel ?? '').trim();
  const slash = trimmed.indexOf('/');
  if (slash > 0 && slash < trimmed.length - 1) {
    return { provider: trimmed.slice(0, slash), model: trimmed.slice(slash + 1) };
  }
  return { provider: runtime, model: trimmed || runtime };
}

function parseMaybeJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export function emitOarWorkerSessionSpans(
  input: OarWorkerSessionSpanInput,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const target = runtimeTarget(env);
  if (target === null) return;
  const environment = otelEnvironment(otelConfigEnv(env));
  const { provider, model } = splitProviderAndModel(input.model, input.runtime);
  const startAt = Math.min(input.createdAt, input.endedAt);
  const endAt = Math.max(startAt, input.endedAt);

  let userPrompt = input.prompt?.trim() ?? '';
  const assistantChunks: string[] = [];
  let maxCum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const perCallSum = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const toolOrder: string[] = [];
  const tools = new Map<
    string,
    {
      id: string;
      name: string;
      arguments: unknown;
      inputText: string;
      result: unknown;
      isError: boolean;
      startAt: number;
      endAt: number;
    }
  >();

  for (const record of input.records) {
    const payload =
      record.payload !== null && typeof record.payload === 'object'
        ? (record.payload as Record<string, unknown>)
        : {};
    if (record.kind === 'user' && userPrompt === '') {
      const text = typeof payload.text === 'string' ? payload.text.trim() : '';
      if (text !== '') userPrompt = text;
    } else if (record.kind === 'assistant') {
      const chunk =
        typeof payload.text === 'string'
          ? payload.text
          : typeof payload.delta === 'string'
            ? payload.delta
            : '';
      if (chunk !== '') assistantChunks.push(chunk);
    } else if (record.kind === 'usage') {
      const extracted = extractRecordUsage(record);
      if (extracted.cumulative !== null) {
        maxCum = {
          input: Math.max(maxCum.input, extracted.cumulative.input),
          output: Math.max(maxCum.output, extracted.cumulative.output),
          cacheRead: Math.max(maxCum.cacheRead, extracted.cumulative.cacheRead ?? 0),
          cacheWrite: Math.max(maxCum.cacheWrite, extracted.cumulative.cacheWrite ?? 0),
        };
      } else if (extracted.perCall !== null) {
        perCallSum.input += extracted.perCall.input;
        perCallSum.output += extracted.perCall.output;
        perCallSum.cacheRead += extracted.perCall.cacheRead ?? 0;
        perCallSum.cacheWrite += extracted.perCall.cacheWrite ?? 0;
      }
    } else if (record.kind === 'tool') {
      const callId = String(payload.callId ?? payload.id ?? record.oarSeq);
      const name = String(payload.tool ?? payload.toolName ?? payload.name ?? 'tool');
      const stage = typeof payload.stage === 'string' ? payload.stage : '';
      let entry = tools.get(callId);
      if (entry === undefined) {
        entry = {
          id: callId,
          name,
          arguments: undefined,
          inputText: '',
          result: undefined,
          isError: false,
          startAt: record.at,
          endAt: record.at,
        };
        tools.set(callId, entry);
        toolOrder.push(callId);
      }
      if (stage === 'started' || stage === 'input') {
        const args = toolArgumentsOfPayload(payload);
        if (args !== null) entry.arguments = args;
      } else if (stage === 'input_delta') {
        const delta =
          typeof payload.delta === 'string'
            ? payload.delta
            : typeof payload.inputDelta === 'string'
              ? payload.inputDelta
              : '';
        entry.inputText += delta;
      } else if (stage === 'ended') {
        entry.endAt = Math.max(entry.startAt, record.at);
        entry.result = toolOutputOfPayload(payload);
        entry.isError =
          payload.result === 'failed' ||
          payload.result === 'error' ||
          payload.isError === true ||
          (typeof payload.exitCode === 'number' && payload.exitCode !== 0);
      }
    }
  }

  const assistantText = assistantChunks.join('');
  const usage: TokenCounts = {
    input: maxCum.input + perCallSum.input,
    output: maxCum.output + perCallSum.output,
    cacheRead: maxCum.cacheRead + perCallSum.cacheRead,
    cacheWrite: maxCum.cacheWrite + perCallSum.cacheWrite,
  };
  const rootSpanId = otlpRootSpanIdOfBuild(input.sessionId);
  const traceId = otlpTraceIdOfBuild(input.sessionId);
  const sessionAttr = input.parentChiefThreadId ?? input.sessionId;
  const failed = input.status === 'failed' || input.status === 'rate_limited';
  const spans: CairnSpan[] = [
    {
      traceId,
      spanId: rootSpanId,
      name: GENAI_OPERATION.invokeAgent,
      kind: 'internal',
      startMs: startAt,
      endMs: endAt,
      attributes: {
        'gen_ai.operation.name': GENAI_OPERATION.invokeAgent,
        'cairn.session_id': input.sessionId,
        'cairn.team_id': input.teamId,
        ...(input.projectId === null ? {} : { 'cairn.project_id': input.projectId }),
        'cairn.runtime': input.runtime,
        'cairn.status': input.status,
        ...langfuseTraceAttributes({
          name: 'worker-session',
          sessionId: sessionAttr,
          tags: ['cairn', 'worker-session', input.runtime],
          environment,
        }),
        ...observationAttributes({
          ...(userPrompt === '' ? {} : { input: userPrompt }),
          ...(assistantText === '' ? {} : { output: assistantText }),
        }),
        ...langfuseEnvironmentAttributes(environment),
      },
      ...(failed ? { error: otelErrorMessage(input.errorMessage) ?? input.status } : {}),
    },
    {
      parent: { traceId, spanId: rootSpanId },
      name: `chat ${model}`.trim(),
      kind: 'client',
      startMs: startAt,
      endMs: endAt,
      attributes: {
        ...observationAttributes({
          ...(userPrompt === '' ? {} : { input: userPrompt }),
          ...(assistantText === '' ? {} : { output: assistantText }),
        }),
        ...chatAttributes(
          { provider, model, finishReason: input.status, usage },
          { provider, model },
        ),
        ...langfuseEnvironmentAttributes(environment),
      },
      ...(failed ? { error: otelErrorMessage(input.errorMessage) ?? input.status } : {}),
    },
  ];

  for (const callId of toolOrder) {
    const entry = tools.get(callId);
    if (entry === undefined) continue;
    const args =
      entry.arguments !== undefined
        ? entry.arguments
        : entry.inputText !== ''
          ? parseMaybeJson(entry.inputText)
          : undefined;
    spans.push({
      parent: { traceId, spanId: rootSpanId },
      name: `execute_tool ${entry.name}`,
      kind: 'internal',
      startMs: entry.startAt,
      endMs: entry.endAt,
      attributes: {
        ...executeToolAttributes({
          name: entry.name,
          callId: entry.id,
          arguments: otelJsonText(args),
          result: otelJsonText(entry.result),
        }),
        ...langfuseEnvironmentAttributes(environment),
      },
      ...(entry.isError ? { error: 'tool error' } : {}),
    });
  }

  push(target, env, redactSecrets(spans).value as CairnSpan[]);
}
