import { and, eq, sql } from 'drizzle-orm';
import { chiefTurnUsage } from '../../../db/schema.js';
import {
  type CoordinatorTurnSpanRecord,
  emitCoordinatorTurnSpans,
} from '../../../system/runtime-otel.js';
import { classifyTtftBucket } from '../ttft-metrics.js';
import type { CoordinatorTurnInput, ManagedThreadSession, SupervisorState } from './types.js';

export interface TurnToolCallEntry {
  id: string;
  name: string;
  arguments: unknown;
  inputText: string;
  result: unknown;
  isError: boolean;
  startAt: number;
  endAt: number;
}

export interface TurnUsageCounters {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RecordTurnTelemetryParams {
  readonly state: SupervisorState;
  readonly managed: ManagedThreadSession;
  readonly input: CoordinatorTurnInput;
  readonly provider: string;
  readonly timing: { readonly coldOpen: boolean; readonly sessionOpenMs: number } | undefined;
  readonly compactingAtTurnStart: boolean;
  readonly turnStartAt: number;
  readonly firstTokenAt: number | undefined;
  readonly firstTextAt: number | undefined;
  readonly recordedTtft: boolean;
  readonly finalStatus: 'completed' | 'failed' | 'aborted';
  readonly terminalError: string | undefined;
  readonly nextPrompt: string;
  readonly sealedSegments: readonly string[];
  readonly finalAssistantText: string;
  readonly turnUsage: TurnUsageCounters;
  readonly toolOrder: readonly string[];
  readonly toolCalls: ReadonlyMap<string, TurnToolCallEntry>;
}

export function recordTurnTelemetry(params: RecordTurnTelemetryParams): void {
  const {
    state,
    managed,
    input,
    provider,
    timing,
    compactingAtTurnStart,
    turnStartAt,
    firstTokenAt,
    firstTextAt,
    recordedTtft,
    finalStatus,
    terminalError,
    nextPrompt,
    sealedSegments,
    finalAssistantText,
    turnUsage,
    toolOrder,
    toolCalls,
  } = params;

  const measuredTtftMs =
    firstTokenAt !== undefined ? Math.max(0, firstTokenAt - turnStartAt) : null;
  if (!recordedTtft && measuredTtftMs !== null) {
    const usageStepId = input.messageId ?? `${managed.sessionId}:${managed.live.runEpoch}`;
    try {
      state.deps.db
        .update(chiefTurnUsage)
        .set({ ttftMs: sql`coalesce(${chiefTurnUsage.ttftMs}, ${measuredTtftMs})` })
        .where(
          and(
            eq(chiefTurnUsage.stepId, usageStepId),
            eq(chiefTurnUsage.threadId, managed.threadId),
          ),
        )
        .run();
    } catch (err) {
      state.deps.logger?.warn?.(
        { threadId: managed.threadId, stepId: usageStepId, err },
        'failed to persist coordinator turn TTFT',
      );
    }
  }

  const ttftBucket = classifyTtftBucket({
    coldOpen: timing?.coldOpen ?? false,
    compacting: compactingAtTurnStart,
  });
  if (measuredTtftMs !== null) {
    state.ttftMetrics.record({ bucket: ttftBucket, ttftMs: measuredTtftMs });
  }
  state.deps.logger?.info?.(
    {
      event: 'oar_coordinator_turn_timing',
      threadId: managed.threadId,
      sessionId: managed.sessionId,
      kind: input.kind,
      runtime: managed.runtime,
      ...(managed.model !== undefined ? { model: managed.model } : {}),
      ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
      coldOpen: timing?.coldOpen ?? false,
      ttftBucket,
      sessionOpenMs: timing?.sessionOpenMs ?? 0,
      ttftMs: measuredTtftMs,
      firstTextMs: firstTextAt !== undefined ? Math.max(0, firstTextAt - turnStartAt) : null,
      totalMs: Math.max(0, Date.now() - turnStartAt),
      toolCount: toolOrder.length,
      status: finalStatus,
    },
    'completed OAR coordinator turn',
  );

  if (input.messageId === undefined) return;
  try {
    const fullModel = (managed.model ?? managed.runtime).trim();
    const slash = fullModel.indexOf('/');
    const otelProvider =
      slash > 0 && slash < fullModel.length - 1 ? fullModel.slice(0, slash) : provider;
    const otelModel =
      slash > 0 && slash < fullModel.length - 1 ? fullModel.slice(slash + 1) : fullModel;
    const combinedOutput = [
      ...sealedSegments,
      ...(finalAssistantText !== '' ? [finalAssistantText] : []),
    ].join('\n\n');
    const records: CoordinatorTurnSpanRecord[] = [
      {
        kind: 'chat',
        input: nextPrompt,
        output: combinedOutput,
        at: turnStartAt,
        endAt: Math.max(turnStartAt, Date.now()),
        ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
        provider: otelProvider,
        model: otelModel,
        finishReason: finalStatus,
        usage: turnUsage,
        ...(terminalError !== undefined ? { errorMessage: terminalError } : {}),
      },
    ];
    for (const callId of toolOrder) {
      const entry = toolCalls.get(callId);
      if (entry === undefined) continue;
      let parsedArgs = entry.arguments;
      if (parsedArgs === undefined && entry.inputText !== '') {
        try {
          parsedArgs = JSON.parse(entry.inputText) as unknown;
        } catch {
          parsedArgs = entry.inputText;
        }
      }
      records.push({
        kind: 'tool',
        id: entry.id,
        name: entry.name,
        arguments: parsedArgs,
        result: entry.result,
        isError: entry.isError,
        startAt: entry.startAt,
        endAt: entry.endAt,
      });
    }
    emitCoordinatorTurnSpans(
      {
        threadId: managed.threadId,
        stepId: input.messageId,
        provider: otelProvider,
        model: otelModel,
      },
      records,
      state.deps.env,
    );
  } catch (err) {
    state.deps.logger?.warn?.(
      { threadId: managed.threadId, stepId: input.messageId, err },
      'failed to emit coordinator turn OTel spans',
    );
  }
}
