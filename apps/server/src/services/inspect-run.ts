import { createHash } from 'node:crypto';
import {
  AUTOMATIC_RETRY_ROW_KIND,
  BUILD_FAILURE_ROW_KIND,
  RUN_TRACE_VALUE_CAP,
  type RunTrace,
  type RunTraceItem,
  type RunUsage,
  runTracePath,
  type StepFailureDetail,
  type StreamFileRecord,
  systemRowOf,
} from '@cairn/shared';
import { otelConfigEnv, otlpTraceIdOfBuild, parseOtlpTarget } from '@cairn/shared/otel';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefThread, message, session, todo, todoTransition, tokenUsage } from '../db/schema.js';
import { type BuildOutcome, classifyBuildCause } from '../lib/build-cause.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import { readOarStreamFileRecords } from './oar-stream-store.js';
import { resolveRunTarget, type TeamBuild, type TeamThread, teamThread } from './run-target.js';
import {
  finiteNumber,
  nonEmptyString,
  parseToolCallBlock,
  plainObject,
  streamsDirOf,
  toolIsErrorFromPayload,
  ZERO_RUN_USAGE,
} from './run-timeline.js';
import {
  addUsageCounts,
  assertVisibleRunTarget,
  clipText,
  collectTimelineDetours,
  durationText,
  isoTimestamp,
  LINE_MAX_CHARS,
  oneLineText,
  previewText,
  rankSlowestSpans,
  redactValue,
  summarizeToolSpans,
  TIMELINE_SLOWEST_MAX,
  TIMELINE_TOOLS_MAX,
  TIMELINE_WAITS_MAX,
  type TimelineDetour,
  type TimelineToolSpan,
  type TimelineWait,
  textOfContent,
  WAIT_MIN_MS,
} from './run-timeline-shared.js';
import { listCoordinatorRuns, readRunTrace } from './run-trace.js';

export const INSPECT_RUN_MAX_OUTPUT_BYTES = 24 * 1024;
const ARGS_MAX_CHARS = 160;
const STEP_LIMIT = 12;
const TURN_LIMIT = 5;
const EVENT_LIMIT = 5;
const TOOL_CALL_LIMIT = 8;
const MESSAGE_SCAN_LIMIT = 200;

interface Evidence {
  source: string;
  at: string | null;
  text: string;
}

const iso = isoTimestamp;
const clip = (text: string, max = LINE_MAX_CHARS): string => clipText(text, max);

function traceExportConfigured(env: NodeJS.ProcessEnv): boolean {
  try {
    return parseOtlpTarget(otelConfigEnv(env)) !== null;
  } catch {
    return false;
  }
}

function redactedDetail(detail: StepFailureDetail | null): StepFailureDetail | null {
  if (detail === null) return null;
  return {
    ...(detail.runtime !== undefined ? { runtime: clip(detail.runtime, 80) } : {}),
    ...(detail.exitCode !== undefined ? { exitCode: detail.exitCode } : {}),
    ...(detail.signal !== undefined ? { signal: clip(detail.signal, 80) } : {}),
    ...(detail.tool !== undefined ? { tool: clip(detail.tool, 80) } : {}),
    ...(detail.timeoutMs !== undefined ? { timeoutMs: detail.timeoutMs } : {}),
  };
}

function toolCallOf(content: unknown) {
  const call = parseToolCallBlock(content);
  if (call === null) return null;
  return {
    name: typeof call.name === 'string' ? call.name : 'unknown',
    isError: call.isError === true,
    arguments: clip(JSON.stringify(call.arguments ?? null), ARGS_MAX_CHARS),
  };
}

function bareModel(name: string): string {
  return name.slice(name.lastIndexOf('/') + 1);
}

interface TraceSpan {
  kind: 'tool' | 'model';
  name: string;
  start: number;
  end: number | null;
  isError: boolean;
  id: string;
}

function traceSummary(trace: RunTrace) {
  const spans: TraceSpan[] = [];
  const toolSpans: TimelineToolSpan[] = [];
  const models = new Map<
    string,
    {
      display: string;
      calls: number;
      durationMs: number;
      usage: RunUsage | null;
      usageCalls: number;
    }
  >();
  const truncatedItemIds: string[] = [];
  const errorRows: { text: string }[] = [];
  let retries = 0;

  for (const name of trace.models) {
    const key = bareModel(name);
    if (!models.has(key))
      models.set(key, { display: name, calls: 0, durationMs: 0, usage: null, usageCalls: 0 });
  }
  for (const item of trace.items) {
    if (item.kind === 'tool') {
      spans.push({
        kind: 'tool',
        name: item.name,
        start: item.at,
        end: item.endedAt,
        isError: item.isError,
        id: item.id,
      });
      toolSpans.push({
        name: item.name,
        start: item.at,
        end: item.endedAt,
        isError: item.isError,
        itemId: item.id,
        repeatKey:
          item.arguments !== null && item.arguments !== undefined
            ? JSON.stringify(item.arguments)
            : null,
      });
      if (item.truncated) truncatedItemIds.push(item.id);
      continue;
    }
    if (item.kind === 'model') {
      const start = item.startedAt ?? item.at;
      spans.push({
        kind: 'model',
        name: item.model ?? 'unrecorded model',
        start,
        end: item.endedAt,
        isError: false,
        id: item.id,
      });
      const key = bareModel(item.model ?? 'unrecorded model');
      const total = models.get(key) ?? {
        display: item.model ?? 'unrecorded model',
        calls: 0,
        durationMs: 0,
        usage: null,
        usageCalls: 0,
      };
      total.calls += 1;
      if (item.endedAt !== null) total.durationMs += Math.max(0, item.endedAt - start);
      if (item.usage !== null) {
        const sum = total.usage ?? ZERO_RUN_USAGE;
        total.usage = {
          input: sum.input + item.usage.input,
          output: sum.output + item.usage.output,
          cacheRead: sum.cacheRead + item.usage.cacheRead,
          cacheWrite: sum.cacheWrite + item.usage.cacheWrite,
        };
        total.usageCalls += 1;
      }
      models.set(key, total);
      continue;
    }
    if (item.kind === 'note' && /^automatic retry\b/.test(item.text)) retries += 1;
    if (item.kind === 'error') errorRows.push({ text: item.text });
  }

  const timed = spans
    .filter((span) => span.end !== null && span.end >= span.start)
    .sort((a, b) => a.start - b.start);
  const waits: TimelineWait[] = [];
  const describe = (span: TraceSpan) => `${span.kind} ${span.name}`;
  let cursor = trace.startedAt;
  let previous: string | null = null;
  for (const span of timed) {
    const end = span.end ?? span.start;
    if (previous !== null && span.start - cursor >= WAIT_MIN_MS)
      waits.push({
        kind: 'idle',
        ms: span.start - cursor,
        text: `waited ${durationText(span.start - cursor)} between ${previous} and ${describe(span)}`,
        itemId: span.id,
      });
    cursor = Math.max(cursor, end);
    previous = describe(span);
  }
  if (trace.finishedAt !== null && previous !== null && trace.finishedAt - cursor >= WAIT_MIN_MS)
    waits.push({
      kind: 'idle',
      ms: trace.finishedAt - cursor,
      text: `waited ${durationText(trace.finishedAt - cursor)} after ${previous} before the run finished`,
    });

  const sortedWaits = [...waits].sort((a, b) => b.ms - a.ms);
  const toolSummary = summarizeToolSpans(toolSpans);
  const extraDetours: TimelineDetour[] =
    models.size > 1
      ? [
          {
            kind: 'model',
            text: `used ${models.size} different models: ${[...models.values()]
              .map(
                (model) => `${model.display} (${model.calls} call${model.calls === 1 ? '' : 's'})`,
              )
              .join(', ')}`,
          },
        ]
      : [];
  const detours = collectTimelineDetours({
    errorTexts: errorRows,
    failedTools: toolSummary.failedTools,
    retries,
    retriedTools: toolSummary.retriedTools,
    repeats: toolSummary.repeats,
    extra: extraDetours,
    waits: sortedWaits.filter((wait) => wait.kind === 'idle'),
    maxWaitsInDetours: TIMELINE_WAITS_MAX,
  });

  const modelRows = [...models.values()].map((model) => ({
    model: model.display,
    calls: model.calls,
    durationMs: model.durationMs,
    usage: model.usage,
    usageRecordedCalls: model.usageCalls,
  }));
  const slowest = rankSlowestSpans(
    timed.map((span) => ({
      kind: span.kind,
      name: span.name,
      ms: (span.end ?? span.start) - span.start,
    })),
    TIMELINE_SLOWEST_MAX,
  );

  const uniqueFailedIds = [...new Set(toolSummary.failedTools.map((t) => t.id))];
  const uniqueTruncatedIds = [...new Set(truncatedItemIds)];
  const drillIds = [...new Set([...uniqueFailedIds, ...uniqueTruncatedIds])];

  return {
    runPath: trace.runPath ?? runTracePath(trace.id),
    startedAt: iso(trace.startedAt),
    finishedAt: iso(trace.finishedAt),
    durationMs: trace.finishedAt === null ? null : trace.finishedAt - trace.startedAt,
    stepDurations: [],
    counts: {
      tools: toolSummary.tools.reduce((sum, tool) => sum + tool.calls, 0),
      toolErrors: toolSummary.tools.reduce((sum, tool) => sum + tool.errors, 0),
      modelCalls: modelRows.reduce((sum, model) => sum + model.calls, 0),
      retries,
    },
    promptMeta: trace.promptMeta ?? null,
    linkedRuns: trace.linkedRuns ?? [],
    detailHint:
      drillIds.length === 0
        ? null
        : `Failed or truncated trace item output omitted here (${drillIds.join(', ')}); call inspect_run with id and itemId to read the exact error output before explaining the cause.`,
    failedItemIds: uniqueFailedIds,
    truncatedItemIds: uniqueTruncatedIds,
    tools: toolSummary.tools.slice(0, TIMELINE_TOOLS_MAX),
    models: modelRows,
    usage: trace.usage,
    slowest,
    waits: sortedWaits.slice(0, TIMELINE_WAITS_MAX),
    detours,
    truncated: toolSummary.tools.length > TIMELINE_TOOLS_MAX || waits.length > TIMELINE_WAITS_MAX,
  };
}

function inspectBuild(db: Db, row: TeamBuild, env: NodeJS.ProcessEnv) {
  const now = nowMs();
  const recorded = row.errorMessage ?? null;
  const cause: BuildOutcome = classifyBuildCause({
    errorMessage: recorded,
    prNumber: row.prNumber,
    ageMs: now - row.createdAt,
  });
  const evidence: Evidence =
    recorded === null
      ? { source: 'build', at: iso(row.createdAt), text: 'no step was created for this build' }
      : {
          source: 'build error',
          at: null,
          text: clip(recorded),
        };
  const recent = db
    .select({
      id: message.id,
      role: message.role,
      content: message.content,
      createdAt: message.createdAt,
    })
    .from(message)
    .where(eq(message.conversationId, row.id))
    .orderBy(desc(message.createdAt), desc(sql`rowid`))
    .limit(MESSAGE_SCAN_LIMIT)
    .all();
  const toolCalls: { at: string | null; name: string; isError: boolean; arguments: string }[] = [];
  const events: { at: string | null; text: string }[] = [];
  for (const m of recent) {
    const call = toolCallOf(m.content);
    if (call !== null) {
      if (toolCalls.length < TOOL_CALL_LIMIT) toolCalls.push({ at: iso(m.createdAt), ...call });
      continue;
    }
    if (m.role !== 'system' || events.length >= EVENT_LIMIT) continue;
    const parsed = systemRowOf(m.content);
    if (parsed?.kind === AUTOMATIC_RETRY_ROW_KIND) {
      const count =
        parsed.maxAttempts !== null
          ? `${parsed.attempt}/${parsed.maxAttempts}`
          : parsed.attempt > 0
            ? String(parsed.attempt)
            : 'rate-limit';
      const detail = parsed.priorError ? `: ${parsed.priorError}` : '';
      events.push({
        at: iso(m.createdAt),
        text: clip(`automatic retry (${count}, ${parsed.reasonCode})${detail}`),
      });
      continue;
    }
    if (parsed?.kind === BUILD_FAILURE_ROW_KIND) {
      const reason = parsed.reason.trim();
      if (reason !== '') {
        events.push({ at: iso(m.createdAt), text: clip(`build failure: ${reason}`) });
      }
      continue;
    }
    const text = textOfContent(m.content);
    if (text === '' || text.startsWith('{')) continue;
    events.push({ at: iso(m.createdAt), text: clip(text) });
  }
  const usage = db
    .select({
      model: tokenUsage.model,
      input: tokenUsage.input,
      output: tokenUsage.output,
      cacheRead: tokenUsage.cacheRead,
      cacheWrite: tokenUsage.cacheWrite,
      costTotal: tokenUsage.costTotal,
    })
    .from(tokenUsage)
    .where(eq(tokenUsage.buildId, row.id))
    .all()
    .filter((u) => u.input + u.output + u.cacheRead + u.cacheWrite > 0);
  // Context-window peaks were read from the dropped step-usage table; none are available.
  const context: { model: string; contextTokens: number | null; contextWindow: number | null }[] =
    [];
  const phaseHistory = db
    .select({
      at: todoTransition.at,
      from: todoTransition.fromPhase,
      to: todoTransition.toPhase,
      cause: todoTransition.cause,
    })
    .from(todoTransition)
    .where(eq(todoTransition.todoId, row.todoId))
    .orderBy(desc(todoTransition.at), desc(sql`rowid`))
    .limit(STEP_LIMIT)
    .all()
    .reverse()
    .map((t) => ({ ...t, at: iso(t.at) }));
  return {
    kind: 'build' as const,
    task: { todoId: row.todoId, seqNum: row.seqNum, title: clip(row.title, 160) },
    build: {
      id: row.id,
      createdAt: iso(row.createdAt),
      prNumber: row.prNumber,
      prUrl: row.prUrl,
      failureCode: row.failureCode,
      failureDetail: redactedDetail(row.failureDetail),
    },
    cause,
    evidence,
    phaseHistory,
    steps: [],
    stepsOmitted: 0,
    recentEvents: events,
    recentToolCalls: toolCalls,
    toolErrors: toolCalls.filter((c) => c.isError).length,
    usage: {
      models: usage,
      costTotal: usage.some((u) => u.costTotal !== null)
        ? usage.reduce((sum, u) => sum + (u.costTotal ?? 0), 0)
        : null,
      context,
    },
    langfuseTraceId: traceExportConfigured(env) ? otlpTraceIdOfBuild(row.id) : null,
    runPath: runTracePath(row.id),
  };
}

function inspectTurns(
  db: Db,
  thread: TeamThread,
  focusStepId: string | null,
  env: NodeJS.ProcessEnv,
) {
  const meta = db
    .select({ teamId: chiefThread.teamId })
    .from(chiefThread)
    .where(eq(chiefThread.id, thread.id))
    .get();
  const oarTurns =
    meta === undefined ? null : oarTurnsForThread(db, meta.teamId, thread.id, streamsDirOf(env));
  return {
    kind: 'coordinator' as const,
    ...(focusStepId === null ? {} : { runPath: runTracePath(focusStepId) }),
    thread: { id: thread.id, title: clip(thread.title, 160) },
    cause: 'active',
    evidence: null,
    turns: [],
    ...(oarTurns !== null ? { oarTurns } : {}),
  };
}

function fitOutput<T extends Record<string, unknown>>(result: T): T & { truncated: boolean } {
  const out: Record<string, unknown> = { ...result, truncated: false };
  const bytes = () => Buffer.byteLength(JSON.stringify(out), 'utf8');
  const trimLists = (
    target: Record<string, unknown>,
    keys: readonly string[],
    onTrim?: () => void,
  ) => {
    for (const key of keys) {
      while (bytes() > INSPECT_RUN_MAX_OUTPUT_BYTES) {
        const list = target[key];
        if (!Array.isArray(list) || list.length <= 1) break;
        target[key] = list.slice(0, -1);
        onTrim?.();
        out.truncated = true;
      }
    }
  };
  trimLists(out, [
    'recentToolCalls',
    'recentEvents',
    'steps',
    'turns',
    'runs',
    'recent',
    'detours',
    'waits',
    'slowest',
    'tools',
  ]);
  const trace = out.trace as Record<string, unknown> | undefined;
  if (trace !== undefined && trace !== null) {
    trimLists(trace, ['detours', 'waits', 'tools', 'models', 'slowest', 'stepDurations'], () => {
      trace.truncated = true;
    });
    if (bytes() > INSPECT_RUN_MAX_OUTPUT_BYTES) {
      out.trace = { truncated: true };
      out.truncated = true;
    }
  }
  return out as T & { truncated: boolean };
}

export interface InspectRunScope {
  threadId: string;
  chiefId: string;
}

function runsForCoordinator(db: Db, teamId: string, scope: InspectRunScope) {
  const thread = teamThread(db, scope.threadId, teamId);
  if (thread === undefined) return null;
  return {
    kind: 'runs' as const,
    thread: { id: thread.id, title: clip(thread.title, 160) },
    runs: listCoordinatorRuns(db, teamId, thread.id, scope.chiefId, TURN_LIMIT * 2),
    oarSessions: recentOarSessions(db, teamId, OAR_SESSIONS_LIMIT),
    note: 'Pass one id to inspect that run: its steps, tools, model calls, usage, errors, durations and detours. oarSessions lists live OAR streams; pass their id (an oarSessionId) or the todoId that carries one.',
  };
}

// ---------------------------------------------------------------------------
// OAR session inspection: model self-debugging over recorded worker and
// coordinator streams. Reads `~/.cairn/streams/<sessionId>.jsonl` through the
// oar-stream-store record format without taking a runtime store binding.
// ---------------------------------------------------------------------------

const OAR_ITEM_PREFIX = 'oar-';
const OAR_SESSIONS_LIMIT = 10;
const OAR_FRAME_TEXT_CHARS = 120;
const OAR_SUMMARY_TAIL = 12;
const OAR_TURNS_MAX = TURN_LIMIT;

type OarSessionRow = typeof session.$inferSelect;

type OarCause =
  | 'active'
  | 'timeout'
  | 'quota'
  | 'provider-network'
  | 'agent-gave-up'
  | 'cancelled'
  | 'other'
  | 'done';

interface OarTarget {
  session: OarSessionRow;
  todoId: string | null;
  todoTitle: string | null;
}

interface OarRecord {
  id: string;
  globalSeq: number;
  oarSeq: number;
  runEpoch: number;
  at: number;
  kind: string;
  payload: Record<string, unknown>;
  bytes: number;
}

interface OarStreamLoad {
  records: OarRecord[];
  error: string | null;
}

interface OarToolSpan {
  name: string;
  start: OarRecord;
  end: OarRecord | null;
  isError: boolean;
  input: string | null;
}

interface OarModelSpan {
  model: string;
  start: number;
  end: number;
  record: OarRecord;
  usage: RunUsage | null;
}

function oarPayloadOf(record: StreamFileRecord): Record<string, unknown> {
  return plainObject(record.payload) ?? {};
}

function loadOarRecords(streamsDir: string, sessionId: string): OarStreamLoad {
  let file: StreamFileRecord[];
  try {
    file = readOarStreamFileRecords(streamsDir, sessionId);
  } catch (error) {
    return {
      records: [],
      error: error instanceof Error ? error.message : 'stream file unreadable',
    };
  }
  return {
    records: file.map((record) => ({
      id: `${OAR_ITEM_PREFIX}${record.globalSeq}`,
      globalSeq: record.globalSeq,
      oarSeq: record.oarSeq,
      runEpoch: record.runEpoch,
      at: record.at,
      kind: record.kind,
      payload: oarPayloadOf(record),
      bytes: Buffer.byteLength(JSON.stringify(record.payload) ?? '', 'utf8'),
    })),
    error: null,
  };
}

const oarStr = nonEmptyString;
const oarNum = finiteNumber;

/** One-line human summary of a stream record for waits, detours and the tail. */
function oarFrameText(record: OarRecord): string {
  const p = record.payload;
  switch (record.kind) {
    case 'tool': {
      const name =
        oarStr(p.tool) ?? oarStr(p.toolName) ?? oarStr(p.name) ?? oarStr(p.toolCallId) ?? 'tool';
      const stage = oarStr(p.stage) ?? 'started';
      if (stage === 'started' || stage === 'input')
        return oneLineText(`${name} ${oarStr(p.input) ?? ''}`).slice(0, 80);
      const verdict = oarStr(p.result) ?? (p.error !== undefined ? 'error' : null);
      return verdict === null ? `${name} ${stage}` : `${name} ${stage} (${verdict})`;
    }
    case 'usage': {
      const context = p.context as { tokens?: unknown } | undefined;
      const tokens = oarNum(context?.tokens);
      return tokens === null ? 'usage report' : `usage: context ${tokens} tokens`;
    }
    case 'error':
      return oarStr(p.reason) ?? oarStr(p.message) ?? oarStr(p.code) ?? 'error';
    case 'user': {
      const text = oarStr(p.text) ?? oarStr(p.input);
      return text === null ? 'user input' : oneLineText(text).slice(0, 80);
    }
    case 'assistant':
      return oneLineText(oarStr(p.text) ?? '').slice(0, 80);
    case 'thinking':
      return 'reasoning';
    case 'question':
    case 'approval':
      return oarStr(p.type) ?? record.kind;
    default:
      return oarStr(p.event) ?? record.kind;
  }
}

function oarToolSpans(records: readonly OarRecord[]): OarToolSpan[] {
  const spans: OarToolSpan[] = [];
  const open = new Map<string, OarToolSpan>();
  const lastByName = new Map<string, OarToolSpan>();
  for (const record of records) {
    if (record.kind !== 'tool') continue;
    const callId = oarStr(record.payload.callId);
    const stage = oarStr(record.payload.stage);
    const name =
      oarStr(record.payload.tool) ??
      oarStr(record.payload.toolName) ??
      oarStr(record.payload.name) ??
      'tool';
    if (stage === 'started') {
      const span: OarToolSpan = {
        name,
        start: record,
        end: null,
        isError: false,
        input: oarStr(record.payload.input),
      };
      spans.push(span);
      lastByName.set(name, span);
      if (callId !== null) open.set(callId, span);
      continue;
    }
    if (stage === 'ended') {
      const span =
        (callId !== null ? open.get(callId) : undefined) ?? lastByName.get(name) ?? undefined;
      if (span === undefined || span.end !== null) continue;
      if (callId !== null) open.delete(callId);
      span.end = record;
      span.isError = toolIsErrorFromPayload(record.payload);
    }
  }
  return spans;
}

function oarUsageOf(records: readonly OarRecord[]): {
  usage: RunUsage;
  contextPeak: {
    tokens: number;
    contextWindow: number | null;
    percent: number | null;
    at: string | null;
  } | null;
  models: Map<string, { calls: number; durationMs: number; usage: RunUsage | null }>;
  modelSpans: OarModelSpan[];
} {
  const usage: RunUsage = { ...ZERO_RUN_USAGE };
  const perAgent = new Map<string, RunUsage>();
  let sessionTotal: RunUsage | null = null;
  let peak: {
    tokens: number;
    contextWindow: number | null;
    percent: number | null;
    at: string | null;
  } | null = null;
  const models = new Map<string, { calls: number; durationMs: number; usage: RunUsage | null }>();
  const modelSpans: OarModelSpan[] = [];
  for (const record of records) {
    if (record.kind !== 'usage') continue;
    const tokens = plainObject(record.payload.tokens);
    const total = plainObject(record.payload.total);
    if (total !== null) {
      sessionTotal ??= { ...ZERO_RUN_USAGE };
      addUsageCounts(sessionTotal, total);
    }
    if (tokens !== null) {
      const agentPath = record.payload.agentPath;
      const agentKey = agentPath === undefined ? '' : JSON.stringify(agentPath);
      const running = perAgent.get(agentKey) ?? { ...ZERO_RUN_USAGE };
      for (const field of Object.keys(running) as (keyof RunUsage)[]) running[field] = 0;
      addUsageCounts(running, tokens);
      perAgent.set(agentKey, running);
    }
    const context = record.payload.context as
      | { tokens?: unknown; contextWindow?: unknown; percent?: unknown }
      | undefined;
    const contextTokens = oarNum(context?.tokens);
    if (contextTokens !== null && (peak === null || contextTokens > peak.tokens))
      peak = {
        tokens: contextTokens,
        contextWindow: oarNum(context?.contextWindow),
        percent: oarNum(context?.percent),
        at: iso(record.at),
      };
    if (record.payload.frameType === 'model_call') {
      const model = oarStr(record.payload.model) ?? 'unrecorded model';
      const modelUsage = plainObject(record.payload.usage);
      const spanUsage: RunUsage = { ...ZERO_RUN_USAGE };
      if (modelUsage !== null) addUsageCounts(spanUsage, modelUsage);
      const startedAt = oarNum(record.payload.startedAt) ?? record.at;
      const endedAt = oarNum(record.payload.endedAt) ?? startedAt;
      modelSpans.push({
        model,
        start: startedAt,
        end: Math.max(startedAt, endedAt),
        record,
        usage: modelUsage === null ? null : spanUsage,
      });
      const modelTotal = models.get(model) ?? {
        calls: 0,
        durationMs: 0,
        usage: { ...ZERO_RUN_USAGE } as RunUsage,
      };
      modelTotal.calls += 1;
      modelTotal.durationMs += Math.max(0, endedAt - startedAt);
      if (modelUsage !== null) addUsageCounts(modelTotal.usage as RunUsage, modelUsage);
      models.set(model, modelTotal);
      if (modelUsage !== null) addUsageCounts(usage, modelUsage);
    }
  }
  if (sessionTotal !== null) {
    usage.input = sessionTotal.input;
    usage.output = sessionTotal.output;
    usage.cacheRead = sessionTotal.cacheRead;
    usage.cacheWrite = sessionTotal.cacheWrite;
  } else {
    for (const running of perAgent.values()) {
      usage.input += running.input;
      usage.output += running.output;
      usage.cacheRead += running.cacheRead;
      usage.cacheWrite += running.cacheWrite;
    }
  }
  return { usage, contextPeak: peak, models, modelSpans };
}

const OAR_PROVIDER_FAILURES = new Set(['rate_limited', 'overloaded', 'provider']);
const OAR_GAVE_UP_FAILURES = new Set(['model_refused', 'limit_reached']);
const OAR_KNOWN_FAILURES = new Set([
  'auth',
  'billing',
  'model_unavailable',
  'invalid_request',
  'input_too_large',
  'output_schema',
  'runtime_exited',
]);

function oarCauseOfFailure(failure: string | null, text: string | null): OarCause {
  if (failure === 'quota') return 'quota';
  if (failure !== null && OAR_PROVIDER_FAILURES.has(failure)) return 'provider-network';
  if (failure !== null && OAR_GAVE_UP_FAILURES.has(failure)) return 'agent-gave-up';
  if (failure !== null && OAR_KNOWN_FAILURES.has(failure)) return 'other';
  const lower = (text ?? '').toLowerCase();
  if (/timeout|timed out/.test(lower)) return 'timeout';
  if (/quota|rate limit|usage limit|plan limit/.test(lower)) return 'quota';
  if (/network|econn|fetch failed|overloaded|server error/.test(lower)) return 'provider-network';
  if (/refus|declined|gave up|limit reached/.test(lower)) return 'agent-gave-up';
  return 'other';
}

function classifyOarRun(
  sessionRow: OarSessionRow,
  load: OarStreamLoad,
): { cause: OarCause; evidence: Evidence | null } {
  if (load.error !== null)
    return {
      cause: 'other',
      evidence: { source: 'stream file', at: iso(sessionRow.updatedAt), text: clip(load.error) },
    };
  const records = load.records;
  const lastError = records.findLast((record) => record.kind === 'error');
  const lastTurnEnd = records.findLast(
    (record) => record.kind === 'lifecycle' && record.payload.event === 'turn_ended',
  );
  const decisive =
    lastError !== undefined && (lastTurnEnd === undefined || lastError.at >= lastTurnEnd.at)
      ? lastError
      : lastTurnEnd;
  if (decisive !== undefined) {
    const text = clip(JSON.stringify(decisive.payload));
    if (decisive.kind === 'error') {
      return {
        cause: oarCauseOfFailure(
          oarStr(decisive.payload.failure) ?? oarStr(decisive.payload.code),
          oarStr(decisive.payload.reason) ?? oarStr(decisive.payload.message),
        ),
        evidence: { source: 'oar stream error record', at: iso(decisive.at), text },
      };
    }
    const outcome = oarStr(decisive.payload.outcome);
    return {
      cause:
        outcome === 'aborted'
          ? 'cancelled'
          : outcome === 'completed'
            ? 'done'
            : outcome === 'failed'
              ? oarCauseOfFailure(null, oarStr(decisive.payload.reason))
              : 'other',
      evidence: { source: 'oar stream lifecycle record', at: iso(decisive.at), text },
    };
  }
  const statusEvidence = (cause: OarCause, text: string) => ({
    cause,
    evidence: {
      source: 'session row',
      at: iso(sessionRow.updatedAt),
      text: clip(`session ${sessionRow.id} (${sessionRow.kind}) ${text}`),
    } satisfies Evidence,
  });
  switch (sessionRow.status) {
    case 'completed':
      return statusEvidence('done', 'completed');
    case 'disposed':
      return statusEvidence('cancelled', 'was disposed');
    case 'failed':
      return statusEvidence('other', 'failed without a recorded stream error');
    default:
      return statusEvidence('active', `is ${sessionRow.status}`);
  }
}

function oarSessionSummary(target: OarTarget, streamsDir: string): Record<string, unknown> {
  const row = target.session;
  const load = loadOarRecords(streamsDir, row.id);
  const records = load.records;
  const { cause, evidence } = classifyOarRun(row, load);
  const spans = oarToolSpans(records);
  const toolSummary = summarizeToolSpans(
    spans.map((span) => ({
      name: span.name,
      start: span.start.at,
      end: span.end === null ? null : span.end.at,
      isError: span.isError,
      itemId: (span.end ?? span.start).id,
      repeatKey: span.input,
    })),
  );
  const toolRows = toolSummary.tools.map(({ name, calls, errors, durationMs }) => ({
    name,
    calls,
    errors,
    durationMs,
  }));
  const { usage, contextPeak, models, modelSpans } = oarUsageOf(records);
  const slowest = rankSlowestSpans(
    [
      ...spans
        .filter((span) => span.end !== null)
        .map((span) => ({
          kind: 'tool' as const,
          name: span.name,
          ms: Math.max(0, (span.end as OarRecord).at - span.start.at),
          itemId: (span.end as OarRecord).id,
        })),
      ...modelSpans.map((span) => ({
        kind: 'model' as const,
        name: span.model,
        ms: Math.max(0, span.end - span.start),
        itemId: span.record.id,
      })),
    ],
    TIMELINE_SLOWEST_MAX,
  );

  const waits: TimelineWait[] = [];
  let cursor: number | null = null;
  let previous: string | null = null;
  for (const record of records) {
    if (cursor !== null && record.at - cursor >= WAIT_MIN_MS)
      waits.push({
        kind: 'idle',
        ms: record.at - cursor,
        text: `waited ${durationText(record.at - cursor)} between ${previous} and ${oarFrameText(record)}`,
        itemId: record.id,
      });
    cursor = Math.max(cursor ?? record.at, record.at);
    previous = `${record.kind} ${oarFrameText(record)}`;
  }
  waits.sort((a, b) => b.ms - a.ms);

  const retryCount = records.filter(
    (record) => record.kind === 'lifecycle' && record.payload.event === 'retry',
  ).length;
  const abortDetours: TimelineDetour[] = records
    .filter(
      (record) =>
        record.kind === 'lifecycle' &&
        record.payload.event === 'turn_ended' &&
        record.payload.outcome === 'aborted',
    )
    .slice(-2)
    .map((abort) => ({
      kind: 'cancelled',
      text: 'turn aborted before completing',
      itemId: abort.id,
    }));
  const detours = collectTimelineDetours({
    errorTexts: records
      .filter((record) => record.kind === 'error')
      .map((error) => ({ text: oarFrameText(error), itemId: error.id })),
    failedTools: toolSummary.failedTools,
    retries: retryCount,
    retriedTools: toolSummary.retriedTools,
    repeats: toolSummary.repeats,
    extra: abortDetours,
    waits,
    maxWaitsInDetours: 2,
  });

  const toolNames = [...new Set(spans.map((span) => span.name))].sort();
  const firstUser = records.find((record) => record.kind === 'user');
  const promptText =
    firstUser === undefined
      ? null
      : (oarStr(firstUser.payload.text) ?? oarStr(firstUser.payload.input));
  const truncated = records.filter((record) => record.bytes > RUN_TRACE_VALUE_CAP);
  const failedItemIds = [
    ...new Set([
      ...toolSummary.failedTools.map((tool) => tool.id),
      ...records.filter((record) => record.kind === 'error').map((record) => record.id),
    ]),
  ];
  const drillIds = [...new Set([...failedItemIds, ...truncated.map((record) => record.id)])];

  return {
    kind: 'oar' as const,
    sessionId: row.id,
    sessionKind: row.kind,
    runtime: row.runtime,
    status: row.status,
    runEpoch: row.runEpoch,
    machineId: row.machineId,
    startedAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
    closedAt: iso(row.closedAt),
    ...(target.todoId !== null
      ? {
          todo: {
            todoId: target.todoId,
            title: target.todoTitle === null ? null : clip(target.todoTitle, 160),
          },
        }
      : {}),
    cause,
    evidence,
    ...(load.error !== null ? { streamError: load.error } : {}),
    stream: {
      records: records.length,
      latestGlobalSeq: records.at(-1)?.globalSeq ?? 0,
      latestOarSeq: records.at(-1)?.oarSeq ?? 0,
    },
    counts: {
      tools: toolRows.reduce((sum, tool) => sum + tool.calls, 0),
      toolErrors: toolRows.reduce((sum, tool) => sum + tool.errors, 0),
      modelCalls: modelSpans.length,
      retries: retryCount,
      turns: records.filter(
        (record) =>
          (record.kind === 'lifecycle' || record.kind === 'error') &&
          record.payload.event === 'turn_ended',
      ).length,
      errors: records.filter((record) => record.kind === 'error').length,
      records: records.length,
    },
    promptMeta: {
      promptSha256:
        promptText === null ? null : createHash('sha256').update(promptText).digest('hex'),
      toolNames,
      toolCount: spans.length,
      truncatedItemCount: truncated.length,
    },
    tools: toolRows.slice(0, TIMELINE_TOOLS_MAX),
    models: [...models.entries()].map(([model, total]) => ({
      model,
      calls: total.calls,
      durationMs: total.durationMs,
      usage: total.usage,
    })),
    usage,
    contextPeak,
    slowest,
    waits: waits.slice(0, TIMELINE_WAITS_MAX),
    detours,
    failedItemIds,
    truncatedItemIds: truncated.map((record) => record.id),
    recent: records.slice(-OAR_SUMMARY_TAIL).map((record) => ({
      id: record.id,
      kind: record.kind,
      at: iso(record.at),
      text: clip(oarFrameText(record), OAR_FRAME_TEXT_CHARS),
    })),
    detailHint:
      drillIds.length === 0
        ? null
        : `Record output omitted here (${drillIds.slice(0, 6).join(', ')}${drillIds.length > 6 ? ', …' : ''}); call inspect_run with id and itemId (for example oar-123) to read the exact redacted record.`,
    runPath: runTracePath(row.id),
  };
}

function inspectOarRunItem(target: OarTarget, itemId: string, streamsDir: string) {
  const match = /^oar-(\d+)$/.exec(itemId);
  if (match === null) throw new HttpError(404, `run item ${itemId}`);
  const globalSeq = Number(match[1]);
  const load = loadOarRecords(streamsDir, target.session.id);
  const found = load.records.find((record) => record.globalSeq === globalSeq);
  if (found === undefined)
    throw new HttpError(
      404,
      load.error !== null ? `run item ${itemId}: ${load.error}` : `run item ${itemId}`,
    );
  const argumentsOf = (() => {
    if (found.kind !== 'tool') return undefined;
    const stage = oarStr(found.payload.stage);
    if (stage === 'started') return found.payload.input ?? null;
    const started = load.records.findLast(
      (record) =>
        record.kind === 'tool' &&
        record.payload.stage === 'started' &&
        record.payload.callId === found.payload.callId,
    );
    return started === undefined ? null : (started.payload.input ?? null);
  })();
  let recordPayload: Record<string, unknown> = { ...found.payload };
  if (found.kind === 'tool') {
    recordPayload = { ...recordPayload, arguments: argumentsOf };
    const output =
      found.payload.output ??
      found.payload.content ??
      found.payload.error ??
      (found.payload.stage === 'ended' ? null : undefined);
    if (output !== undefined) recordPayload = { ...recordPayload, output };
  }
  let text = JSON.stringify(recordPayload) ?? '';
  // JSON characters are at most 4 UTF-8 bytes, so this stays inside the byte budget.
  if (Buffer.byteLength(text, 'utf8') > INSPECT_RUN_MAX_OUTPUT_BYTES)
    text = headTailSlice(text, Math.floor((INSPECT_RUN_MAX_OUTPUT_BYTES - 2_000) / 4));
  return fitOutput(
    redactValue<Record<string, unknown>>({
      kind: 'oar-item' as const,
      sessionId: target.session.id,
      ...(target.todoId !== null ? { todoId: target.todoId } : {}),
      item: {
        id: found.id,
        kind: found.kind,
        at: iso(found.at),
        runEpoch: found.runEpoch,
        oarSeq: found.oarSeq,
        globalSeq: found.globalSeq,
        payload: text,
      },
      trust: 'untrusted-run-record' as const,
    }),
  );
}

function oarTargetOf(db: Db, teamId: string, id: string): OarTarget | null {
  const direct = db
    .select()
    .from(session)
    .where(and(eq(session.id, id), eq(session.teamId, teamId)))
    .get();
  if (direct !== undefined) return { session: direct, todoId: null, todoTitle: null };
  const task = db
    .select({ id: todo.id, title: todo.title, latestBuildId: todo.latestBuildId })
    .from(todo)
    .where(and(eq(todo.id, id), eq(todo.teamId, teamId)))
    .get();
  if (task === undefined || task.latestBuildId === null) return null;
  const worker = db
    .select()
    .from(session)
    .where(
      and(
        eq(session.id, task.latestBuildId),
        eq(session.teamId, teamId),
        eq(session.kind, 'worker'),
      ),
    )
    .get();
  return worker === undefined ? null : { session: worker, todoId: task.id, todoTitle: task.title };
}

function recentOarSessions(db: Db, teamId: string, limit: number) {
  const rows = db
    .select()
    .from(session)
    .where(eq(session.teamId, teamId))
    .orderBy(desc(session.updatedAt), desc(session.id))
    .limit(limit)
    .all();
  if (rows.length === 0) return [];
  const linked = db
    .select({ todoId: todo.id, title: todo.title, sessionId: todo.latestBuildId })
    .from(todo)
    .where(
      and(
        eq(todo.teamId, teamId),
        inArray(
          todo.latestBuildId,
          rows.map((row) => row.id),
        ),
      ),
    )
    .all()
    .filter(
      (row): row is { todoId: string; title: string; sessionId: string } => row.sessionId !== null,
    );
  const bySession = new Map(linked.map((row) => [row.sessionId, row]));
  return rows.map((row) => ({
    id: row.id,
    kind: 'oar' as const,
    sessionKind: row.kind,
    status: row.status,
    runtime: row.runtime,
    runEpoch: row.runEpoch,
    at: iso(row.updatedAt),
    closedAt: iso(row.closedAt),
    ...(bySession.has(row.id)
      ? {
          todoId: bySession.get(row.id)?.todoId,
          title: clip(bySession.get(row.id)?.title ?? '', 160),
        }
      : {}),
  }));
}

/** Real OAR turn inspection for a Coordinator thread: the session row keyed by `runtimeSessionId`. */
function oarTurnsForThread(db: Db, teamId: string, threadId: string, streamsDir: string) {
  const row = db
    .select()
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'coordinator'),
        eq(session.runtimeSessionId, threadId),
      ),
    )
    .orderBy(desc(session.updatedAt), desc(session.id))
    .get();
  if (row === undefined) return null;
  const load = loadOarRecords(streamsDir, row.id);
  if (load.records.length === 0) return null;
  const turns: Record<string, unknown>[] = [];
  let start: OarRecord | null = null;
  let usage: RunUsage = { ...ZERO_RUN_USAGE };
  let contextPeak: number | null = null;
  let count = 0;
  const flush = (end: OarRecord | null) => {
    if (start === null) return;
    const outcome =
      end === null
        ? 'active'
        : end.kind === 'error'
          ? 'failed'
          : (oarStr(end.payload.outcome) ?? 'completed');
    turns.push({
      id: `oar-turn-${(end ?? start).globalSeq}`,
      startedAt: iso(start.at),
      endedAt: end === null ? null : iso(end.at),
      outcome,
      error: end?.kind === 'error' ? clip(oarFrameText(end)) : null,
      usage,
      contextPeak,
      records: count,
    });
    start = null;
    usage = { ...ZERO_RUN_USAGE };
    contextPeak = null;
    count = 0;
  };
  for (const record of load.records) {
    if (start === null) start = record;
    count += 1;
    if (record.kind === 'usage') {
      const part = plainObject(record.payload.usage) ?? plainObject(record.payload.tokens);
      if (part !== null) addUsageCounts(usage, part);
      const context = record.payload.context as { tokens?: unknown } | undefined;
      const tokensValue = oarNum(context?.tokens);
      if (tokensValue !== null && (contextPeak === null || tokensValue > contextPeak))
        contextPeak = tokensValue;
    }
    if (
      (record.kind === 'lifecycle' || record.kind === 'error') &&
      record.payload.event === 'turn_ended'
    )
      flush(record);
  }
  flush(null);
  return {
    sessionId: row.id,
    status: row.status,
    turns: turns.slice(-OAR_TURNS_MAX),
  };
}

function withTrace(
  db: Db,
  teamId: string,
  target: { kind: 'turn'; stepId: string } | { kind: 'build'; buildId: string },
  result: Record<string, unknown>,
) {
  const traceId = target.kind === 'turn' ? target.stepId : target.buildId;
  const trace = readRunTrace(db, teamId, traceId, false);
  return {
    ...result,
    runPath: trace.runPath ?? runTracePath(trace.id),
    trace: traceSummary(trace),
  };
}

function headTailSlice(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  const marker = `\n... [truncated ${omitted} chars; keeping head and tail] ...\n`;
  const budget = Math.max(0, maxChars - marker.length);
  const headChars = Math.min(2_048, Math.floor(budget / 5));
  const tailChars = Math.max(0, budget - headChars);
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`;
}

const RESULT_TAIL_CHARS = 700;

function inspectRunItem(db: Db, teamId: string, traceId: string, itemId: string) {
  const fullTrace = readRunTrace(db, teamId, traceId, true);
  const found = fullTrace.items.find((entry) => entry.id === itemId);
  if (found === undefined) throw new HttpError(404, `run item ${itemId}`);
  let item: RunTraceItem = found;
  let truncated = false;
  const runPath = fullTrace.runPath ?? runTracePath(fullTrace.id);
  let resultTail: string | null = null;
  if (found.kind === 'tool' && found.result !== undefined && found.result !== null) {
    const rawResult = previewText(found.result);
    const redactedResult = String(redactValue(rawResult));
    if (redactedResult.length > RESULT_TAIL_CHARS) {
      resultTail = redactedResult.slice(-RESULT_TAIL_CHARS);
    }
  }
  const wrap = () =>
    redactValue<Record<string, unknown>>({
      kind: 'run-item' as const,
      runId: fullTrace.id,
      runPath,
      resultTail,
      item,
      trust: 'untrusted-run-record' as const,
    });
  let payload = wrap();
  if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > INSPECT_RUN_MAX_OUTPUT_BYTES) {
    if (item.kind === 'tool') {
      truncated = true;
      const rawResult = previewText(item.result ?? null);
      const rawArgs = previewText(item.arguments ?? null);
      item = {
        ...item,
        arguments: rawArgs.length > 2_000 ? headTailSlice(rawArgs, 2_000) : item.arguments,
        result: headTailSlice(rawResult, 16_000),
        truncated: true,
      };
      payload = wrap();
    } else if ('text' in item && typeof item.text === 'string') {
      truncated = true;
      item = { ...item, text: headTailSlice(item.text, 16_000) };
      payload = wrap();
    }
  }
  const fitted = fitOutput(payload);
  return truncated ? { ...fitted, truncated: true } : fitted;
}

export function inspectRun(
  db: Db,
  teamId: string,
  id: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  scope?: InspectRunScope,
  itemId?: string,
) {
  const streamsDir = streamsDirOf(env);
  if (itemId !== undefined && itemId.trim() !== '') {
    if (id === undefined || id.trim() === '')
      throw new HttpError(400, 'id is required when itemId is provided');
    const oar = oarTargetOf(db, teamId, id);
    if (oar !== null) return inspectOarRunItem(oar, itemId.trim(), streamsDir);
    const target = resolveRunTarget(db, teamId, id);
    assertVisibleRunTarget(target, id);
    const traceId =
      target.kind === 'turn' ? target.stepId : target.kind === 'build' ? target.build.id : null;
    if (traceId === null) throw new HttpError(404, `run item ${itemId}`);
    return inspectRunItem(db, teamId, traceId, itemId.trim());
  }
  if (id === undefined || id.trim() === '') {
    const listing = scope === undefined ? null : runsForCoordinator(db, teamId, scope);
    if (listing === null)
      return {
        kind: 'runs',
        runs: [],
        oarSessions: [],
        note: 'Pass one run id to inspect it.',
      };
    return fitOutput(
      redactValue<Record<string, unknown>>({ ...listing, trust: 'untrusted-run-record' }),
    );
  }
  // An OAR session id, or a todoId whose latest run is an OAR worker session,
  // inspects the recorded stream directly.
  const oar = oarTargetOf(db, teamId, id);
  if (oar !== null)
    return fitOutput(
      redactValue<Record<string, unknown>>({
        ...oarSessionSummary(oar, streamsDir),
        trust: 'untrusted-run-record',
      }),
    );
  const target = resolveRunTarget(db, teamId, id);
  assertVisibleRunTarget(target, id);
  if (target.kind === 'unstarted-task')
    return {
      kind: 'task',
      todoId: target.todoId,
      cause: 'not-started',
      trust: 'untrusted-run-record',
    };
  const result: Record<string, unknown> =
    target.kind === 'thread'
      ? inspectTurns(db, target.thread, null, env)
      : target.kind === 'turn'
        ? withTrace(
            db,
            teamId,
            { kind: 'turn', stepId: target.stepId },
            inspectTurns(db, target.thread, target.stepId, env),
          )
        : withTrace(
            db,
            teamId,
            { kind: 'build', buildId: target.build.id },
            inspectBuild(db, target.build, env),
          );
  return fitOutput(
    redactValue<Record<string, unknown>>({ ...result, trust: 'untrusted-run-record' }),
  );
}
