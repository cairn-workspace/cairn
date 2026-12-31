import { describe, expect, it } from 'vitest';
import {
  createStreamViewCheckpointAccumulator,
  foldStreamViewCheckpointRecord,
  materializeStreamViewCheckpointState,
  STREAM_VIEW_CHECKPOINT_STATE_VERSION,
  snapshotStreamViewCheckpointState,
  streamViewCheckpointSchema,
} from '../src/protocol/stream-checkpoint.js';

describe('stream-checkpoint', () => {
  it('returns null for empty records and safely folds non-object payloads', () => {
    expect(materializeStreamViewCheckpointState([], 'worker')).toBeNull();

    const state = materializeStreamViewCheckpointState(
      [
        { globalSeq: 1, runEpoch: 1, at: 1_700_000_000_001, kind: 'text', payload: null },
        { globalSeq: 2, runEpoch: 1, at: 1_700_000_000_002, kind: 'text', payload: 'raw' },
        { globalSeq: 3, runEpoch: 2, at: 1_700_000_000_003, kind: 'custom', payload: [1, 2, 3] },
      ],
      'coordinator',
    );

    expect(state).not.toBeNull();
    expect(state?.v).toBe(STREAM_VIEW_CHECKPOINT_STATE_VERSION);
    expect(state?.viewKind).toBe('coordinator');
    expect(state?.foldedThroughSeq).toBe(3);
    expect(state?.recordCount).toBe(3);
    expect(state?.lastRunEpoch).toBe(2);
    expect(state?.lastRecordAt).toBe(1_700_000_000_003);
    expect(state?.kindCounts).toEqual({ text: 2, custom: 1 });
    expect(state?.openToolCalls).toEqual([]);
    expect(state?.models).toEqual([]);
    expect(state?.lastLifecycleState).toBeNull();
    expect(state?.lastTerminalStatus).toBeNull();

    const parsedCheckpoint = streamViewCheckpointSchema.parse({
      sessionId: 'sess-1',
      globalSeq: 3,
      viewKind: 'coordinator',
      state,
      createdAt: 1_700_000_000_004,
    });
    expect(parsedCheckpoint.sessionId).toBe('sess-1');
  });

  it('tracks open tool calls across nested schemas, backfills names, and closes ended calls', () => {
    const state = materializeStreamViewCheckpointState(
      [
        {
          globalSeq: 1,
          runEpoch: 1,
          at: 1_700_000_001_000,
          kind: 'tool',
          payload: { call_id: 'c1', stage: 'started' },
        },
        {
          globalSeq: 2,
          runEpoch: 1,
          at: 1_700_000_001_100,
          kind: 'tool',
          payload: {
            call_id: 'c1',
            tool: { tool_name: 'read_file' },
            stage: 'running',
            output: 'chunk',
          },
        },
        {
          globalSeq: 3,
          runEpoch: 1,
          at: 1_700_000_001_200,
          kind: 'tool',
          payload: {
            toolCallId: 'c2',
            toolCall: { name: 'bash' },
            kind: 'tool_call_started',
            output: 'partial',
          },
        },
        {
          globalSeq: 4,
          runEpoch: 1,
          at: 1_700_000_001_300,
          kind: 'tool',
          payload: { tool_call_id: 'c3', title: 'search_docs' },
        },
        {
          globalSeq: 5,
          runEpoch: 1,
          at: 1_700_000_001_400,
          kind: 'tool',
          payload: { id: 'c4', tool: 'grep' },
        },
        {
          globalSeq: 6,
          runEpoch: 1,
          at: 1_700_000_001_500,
          kind: 'tool',
          payload: { callId: 'c5', name: 'write_file' },
        },
        {
          globalSeq: 7,
          runEpoch: 1,
          at: 1_700_000_001_600,
          kind: 'tool',
          payload: { callId: 'c2', kind: 'tool_call_ended' },
        },
        {
          globalSeq: 8,
          runEpoch: 1,
          at: 1_700_000_001_700,
          kind: 'tool',
          payload: { callId: 'c3', exit_code: 1 },
        },
        {
          globalSeq: 9,
          runEpoch: 1,
          at: 1_700_000_001_800,
          kind: 'tool',
          payload: { callId: 'c4', toolResult: { output: 'matched' } },
        },
        {
          globalSeq: 10,
          runEpoch: 1,
          at: 1_700_000_001_900,
          kind: 'tool',
          payload: { callId: 'c5', status: 'Aborted' },
        },
      ],
      'worker',
    );

    expect(state?.openToolCalls).toEqual([
      {
        callId: 'c1',
        name: 'read_file',
        startedSeq: 1,
        startedAt: 1_700_000_001_000,
      },
    ]);
  });

  it('evicts the oldest open tool call when exceeding the 256-entry cap', () => {
    const records = Array.from({ length: 260 }, (_, index) => ({
      globalSeq: index + 1,
      runEpoch: 1,
      at: 1_700_000_000_000 + index,
      kind: 'tool',
      payload: { callId: `call-${index}`, name: `tool-${index}`, stage: 'started' },
    }));

    const state = materializeStreamViewCheckpointState(records, 'worker');
    expect(state?.openToolCalls).toHaveLength(256);
    expect(state?.openToolCalls[0]?.callId).toBe('call-4');
    expect(state?.openToolCalls[255]?.callId).toBe('call-259');
  });

  it('folds per-call usage, scoped cumulative deltas, counter resets, watermarks, and model cap', () => {
    const records = [
      {
        globalSeq: 1,
        runEpoch: 1,
        at: 1_700_000_002_000,
        kind: 'usage',
        payload: {
          usage: {
            input: 100,
            output: 40,
            cacheRead: 20,
            cacheWrite: 10,
            model: 'anthropic/claude-sonnet-4-5',
            context: { tokens: 12_000, contextWindow: 200_000 },
          },
        },
      },
      {
        globalSeq: 2,
        runEpoch: 1,
        at: 1_700_000_002_100,
        kind: 'usage',
        payload: {
          runtimeSessionId: 'rt-1',
          agentPath: ['root', 'worker'],
          tokenUsage: {
            tokens: { input: 500, output: 200, cacheRead: 50, cacheWrite: 25 },
          },
          context_usage: { used: 10_000, size: 128_000 },
          modelId: 'openai/gpt-5.4',
        },
      },
      {
        globalSeq: 3,
        runEpoch: 1,
        at: 1_700_000_002_200,
        kind: 'usage',
        payload: {
          runtimeSessionId: 'rt-1',
          agentPath: ['root', 'worker'],
          tokenUsage: {
            tokens: { input: 700, output: 260, cacheRead: 80, cacheWrite: 25 },
          },
          contextTokens: 25_000,
          contextWindow: 256_000,
        },
      },
      {
        globalSeq: 4,
        runEpoch: 1,
        at: 1_700_000_002_300,
        kind: 'usage',
        payload: {
          runtimeSessionId: 'rt-1',
          agentPath: ['root', 'worker'],
          tokenUsage: {
            tokens: { input: 150, output: 30, cacheRead: 10, cacheWrite: 5 },
          },
        },
      },
      {
        globalSeq: 5,
        runEpoch: 2,
        at: 1_700_000_002_400,
        kind: 'usage',
        payload: {
          runtimeSessionId: 'rt-1',
          agentPath: ['root', 'worker'],
          tokenUsage: {
            tokens: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
          },
        },
      },
    ];

    const state = materializeStreamViewCheckpointState(records, 'worker');
    expect(state?.usage).toEqual({
      input: 100 + 500 + 200 + 150 + 100,
      output: 40 + 200 + 60 + 30 + 50,
      cacheRead: 20 + 50 + 30 + 10 + 0,
      cacheWrite: 10 + 25 + 0 + 5 + 0,
      contextTokens: 25_000,
      contextWindow: 256_000,
    });
    expect(state?.models).toEqual(['anthropic/claude-sonnet-4-5', 'openai/gpt-5.4']);

    const modelRecords = Array.from({ length: 70 }, (_, index) => ({
      globalSeq: index + 1,
      runEpoch: 1,
      at: 1_700_000_003_000 + index,
      kind: 'lifecycle',
      payload: { event: 'model', model: `provider/model-${index % 68}` },
    }));
    const modelState = materializeStreamViewCheckpointState(modelRecords, 'coordinator');
    expect(modelState?.models).toHaveLength(64);
    expect(modelState?.models[0]).toBe('provider/model-0');
    expect(modelState?.models[63]).toBe('provider/model-63');
  });

  it('saturates usage additions at Number.MAX_SAFE_INTEGER without overflow', () => {
    const state = materializeStreamViewCheckpointState(
      [
        {
          globalSeq: 1,
          runEpoch: 1,
          at: 1_700_000_004_000,
          kind: 'usage',
          payload: {
            input: Number.MAX_SAFE_INTEGER - 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
        {
          globalSeq: 2,
          runEpoch: 1,
          at: 1_700_000_004_100,
          kind: 'usage',
          payload: {
            input: 50,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
          },
        },
      ],
      'worker',
    );

    expect(state?.usage.input).toBe(Number.MAX_SAFE_INTEGER);
    expect(state?.usage.output).toBe(10);
  });

  it('normalizes lifecycle states, nested terminal statuses, and isolates snapshots from accumulator', () => {
    const acc = createStreamViewCheckpointAccumulator();
    foldStreamViewCheckpointRecord(acc, {
      globalSeq: 1,
      runEpoch: 1,
      at: 1_700_000_005_000,
      kind: 'lifecycle',
      payload: { event: 'model', model: 'google/gemini-2.5-pro' },
    });
    foldStreamViewCheckpointRecord(acc, {
      globalSeq: 2,
      runEpoch: 1,
      at: 1_700_000_005_100,
      kind: 'lifecycle',
      payload: { state: 'running', outcome: { code: 'rate-limited' } },
    });
    foldStreamViewCheckpointRecord(acc, {
      globalSeq: 3,
      runEpoch: 1,
      at: 1_700_000_005_200,
      kind: 'error',
      payload: { failure: 'error' },
    });
    foldStreamViewCheckpointRecord(acc, {
      globalSeq: 4,
      runEpoch: 1,
      at: 1_700_000_005_300,
      kind: 'tool',
      payload: { callId: 'open-1', name: 'shell' },
    });

    const snap = snapshotStreamViewCheckpointState(acc, 'worker');
    expect(snap.lastLifecycleState).toBe('running');
    expect(snap.lastTerminalStatus).toBe('failed');
    expect(snap.models).toEqual(['google/gemini-2.5-pro']);

    snap.models.push('mutated');
    snap.kindCounts.lifecycle = 999;
    snap.usage.input = 999;
    if (snap.openToolCalls[0]) {
      snap.openToolCalls[0].name = 'mutated';
    }

    const snap2 = snapshotStreamViewCheckpointState(acc, 'worker');
    expect(snap2.models).toEqual(['google/gemini-2.5-pro']);
    expect(snap2.kindCounts.lifecycle).toBe(2);
    expect(snap2.usage.input).toBe(0);
    expect(snap2.openToolCalls[0]?.name).toBe('shell');
  });
});
