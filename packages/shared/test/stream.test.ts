import { describe, expect, test } from 'vitest';
import {
  harnessCapabilityMatrixSchema,
  OAR_STREAM_HTTP_ROUTES,
  streamAppendRequestSchema,
  streamCreateSessionResponseSchema,
  streamReadRequestSchema,
  streamRecordSchema,
  streamViewCheckpointSchema,
  streamWriteCheckpointRequestSchema,
  streamWsClientMessageSchema,
} from '../src/protocol/stream.js';
import {
  formatWorkspaceCheckoutLine,
  WORKSPACE_CHECKOUT_STREAM_TYPE,
  workspaceCheckoutOfStreamPayload,
  workspaceCheckoutStreamPayload,
} from '../src/protocol/stream-workspace-checkout.js';

describe('OAR stream contracts', () => {
  test('wire contracts cover session creation, checkpoint writes, HTTP routes, and WS client messages', () => {
    const session = {
      id: 'session-1',
      teamId: 'team-1',
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: 'agy-native-1',
      machineId: null,
      status: 'active',
      runEpoch: 2,
      nextGlobalSeq: 42,
      epochCursors: { '1': 20, '2': 4 },
      checkpointEveryRecords: 1000,
      disposeAfterIdleMs: null,
      createdAt: 1,
      updatedAt: 2,
      closedAt: null,
    };
    expect(streamCreateSessionResponseSchema.parse({ session }).session.kind).toBe('worker');
    expect(
      streamWriteCheckpointRequestSchema.parse({
        sessionId: 'session-1',
        runEpoch: 2,
        globalSeq: 41,
        viewKind: 'worker',
        state: { folded: true },
      }).globalSeq,
    ).toBe(41);
    expect(
      streamWriteCheckpointRequestSchema.safeParse({
        sessionId: 'session-1',
        globalSeq: 41,
        viewKind: 'worker',
        state: { folded: true },
      }).success,
    ).toBe(false);
    expect(
      streamWriteCheckpointRequestSchema.safeParse({
        sessionId: 'session-1',
        runEpoch: 0,
        globalSeq: 41,
        viewKind: 'worker',
        state: { folded: true },
      }).success,
    ).toBe(false);
    expect(OAR_STREAM_HTTP_ROUTES.records).toBe('/api/oar/sessions/:id/records');
    expect(OAR_STREAM_HTTP_ROUTES.machineAppend).toBe('/api/machine/oar/sessions/:id/append');
    expect(
      streamWsClientMessageSchema.parse({
        type: 'append',
        request: {
          sessionId: 'session-1',
          runEpoch: 2,
          records: [{ oarSeq: 5, at: 3, kind: 'assistant', payload: { text: 'hello' } }],
        },
      }).type,
    ).toBe('append');
  });
  test('accepts an OAR sequence starting at zero and a host-global sequence', () => {
    expect(
      streamRecordSchema.parse({
        sessionId: 'session-1',
        runEpoch: 2,
        oarSeq: 0,
        globalSeq: 41,
        at: 1_793_000_000_000,
        kind: 'assistant',
        payload: { text: '正在检查 README' },
      }),
    ).toMatchObject({ runEpoch: 2, oarSeq: 0, globalSeq: 41 });
  });

  test('rejects a non-integer or negative global sequence', () => {
    const base = {
      sessionId: 'session-1',
      runEpoch: 1,
      oarSeq: 0,
      at: 1,
      kind: 'assistant',
      payload: {},
    };
    expect(streamRecordSchema.safeParse({ ...base, globalSeq: 0 }).success).toBe(false);
    expect(streamRecordSchema.safeParse({ ...base, globalSeq: 1.5 }).success).toBe(false);
  });

  test('append and read requests share explicit sequence-window semantics', () => {
    expect(
      streamAppendRequestSchema.parse({
        sessionId: 'session-1',
        runEpoch: 1,
        records: [{ oarSeq: 0, at: 1, kind: 'lifecycle', payload: { state: 'opened' } }],
      }).records,
    ).toHaveLength(1);
    expect(
      streamReadRequestSchema.parse({
        sessionId: 'session-1',
        viewKind: 'worker',
        afterSeq: 40,
        limit: 100,
      }),
    ).toMatchObject({ afterSeq: 40, limit: 100 });
    expect(
      streamReadRequestSchema.parse({
        sessionId: 'session-1',
        viewKind: 'worker',
        beforeSeq: 41,
        limit: 100,
      }),
    ).toMatchObject({ beforeSeq: 41 });
    expect(
      streamReadRequestSchema.safeParse({
        sessionId: 'session-1',
        viewKind: 'worker',
        afterSeq: 40,
        beforeSeq: 41,
      }).success,
    ).toBe(false);
  });

  test('read windows require an explicit disclosure view', () => {
    expect(streamReadRequestSchema.safeParse({ sessionId: 'session-1', afterSeq: 0 }).success).toBe(
      false,
    );
  });

  test('checkpoint payload is opaque view state bound to one global sequence', () => {
    expect(
      streamViewCheckpointSchema.parse({
        sessionId: 'session-1',
        globalSeq: 88,
        viewKind: 'worker',
        state: { folded: true, openToolCalls: [] },
        createdAt: 2,
      }),
    ).toMatchObject({ globalSeq: 88, viewKind: 'worker' });
  });

  test('AGY capability matrix records unsupported replacement system prompts explicitly', () => {
    const matrix = harnessCapabilityMatrixSchema.parse({
      runtime: 'antigravity',
      version: '1.5.25',
      probedAt: 1,
      operations: {
        open: 'supported',
        prompt: 'supported',
        stream: 'supported',
        abort: 'supported',
        dispose: 'supported',
        resume: 'supported',
        appendSystemPrompt: 'supported',
        replaceSystemPrompt: 'unsupported',
        stdioHostTools: 'supported',
        httpHostToolsWithCredentials: 'unsupported',
        installation: 'unprobed',
        login: 'unprobed',
        accountUsage: 'unprobed',
        upgrade: 'unprobed',
      },
    });
    expect(matrix.operations.replaceSystemPrompt).toBe('unsupported');
  });
});

describe('workspace_checkout stream record (#6664)', () => {
  test('formats and round-trips a successful checkout payload', () => {
    const payload = workspaceCheckoutStreamPayload({
      branch: 'cairn/task-123',
      baseBranch: 'main',
      cwd: '/tmp/ws/task-123',
      status: 'ok',
      reason: null,
    });
    expect(payload.type).toBe(WORKSPACE_CHECKOUT_STREAM_TYPE);
    expect(payload.result).toBe('ok');
    expect(payload.text).toBe(
      'Workspace checkout: branch=cairn/task-123 base=main cwd=/tmp/ws/task-123',
    );
    expect(workspaceCheckoutOfStreamPayload(payload)).toEqual({
      branch: 'cairn/task-123',
      baseBranch: 'main',
      cwd: '/tmp/ws/task-123',
      status: 'ok',
      reason: null,
    });
  });

  test('formats and round-trips a failed checkout payload', () => {
    const checkout = {
      branch: 'cairn/task-123',
      baseBranch: 'main',
      cwd: null,
      status: 'failed' as const,
      reason: 'repository not found',
    };
    const payload = workspaceCheckoutStreamPayload(checkout);
    expect(payload.result).toBe('failed');
    expect(formatWorkspaceCheckoutLine(checkout)).toBe(
      'Workspace checkout failed: branch=cairn/task-123 base=main reason=repository not found',
    );
    expect(workspaceCheckoutOfStreamPayload(payload)).toEqual(checkout);
    expect(workspaceCheckoutOfStreamPayload({ type: 'git_receipt', output: {} })).toBeNull();
  });

  test('preserves optional reused flag on ok checkout payloads', () => {
    const checkout = {
      branch: 'cairn/task-123',
      baseBranch: 'main',
      cwd: '/tmp/ws/task-123',
      status: 'ok' as const,
      reason: null,
      reused: true,
    };
    const payload = workspaceCheckoutStreamPayload(checkout);
    expect(payload.text).toBe(
      'Workspace checkout: branch=cairn/task-123 base=main cwd=/tmp/ws/task-123 reused=true',
    );
    expect(workspaceCheckoutOfStreamPayload(payload)).toEqual(checkout);
  });
});
