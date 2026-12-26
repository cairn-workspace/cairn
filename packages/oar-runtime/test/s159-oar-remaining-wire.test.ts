import { describe, expect, test, vi } from 'vitest';
import {
  classifyOarSessionError,
  DEFAULT_OAR_RETAINED_BYTES,
  ModelConfirmationError,
  type OarRuntimeSession,
  OarWorkerControl,
  oarWorkerSessionOptions,
  type RawEvent,
  ResumeCwdError,
  RuntimeFailureError,
  runOarWorkerSession,
  SessionNotFoundError,
  type SessionOptions,
  SessionUnavailableError,
  UnsupportedOptionError,
} from '../src/index.js';

describe('s159 OAR remaining wire (O4/O5/O7/O9/R15/S3)', () => {
  test('oarWorkerSessionOptions wires endTurnProcessesOnAbort, nativeMemoryDefault, retainedBytes, and name', () => {
    const opts = oarWorkerSessionOptions(
      {
        cwd: '/tmp/worktree-s159',
        runtime: 'codex',
        name: 'Task #42: fix auth',
      },
      undefined,
    );
    expect(opts.endTurnProcessesOnAbort).toBe(true);
    expect(opts.nativeMemoryDefault).toBe('off');
    expect(opts.retainedBytes).toBe(DEFAULT_OAR_RETAINED_BYTES);
    expect(opts.name).toBe('Task #42: fix auth');
  });

  test('openOarRuntimeSession strips refused optional OAR options (endTurnProcessesOnAbort, nativeMemoryDefault, name) cleanly', async () => {
    const seenOptions: SessionOptions[] = [];
    const appended: Array<{ kind: string; payload: unknown }> = [];
    let observerRef: ((record: RawEvent) => void) | undefined;
    const fakeSession: OarRuntimeSession = {
      id: 'native-s159-1',
      rawEvents(observer) {
        observerRef = observer;
        return () => {};
      },
      async prompt() {
        queueMicrotask(() => {
          observerRef?.({
            kind: 'frame',
            seq: 0,
            receivedAt: Date.now(),
            sessionId: 'native-s159-1',
            agentPath: [],
            body: {
              type: 'assistant',
              native: {},
              events: [
                { kind: 'text_delta', text: 'ok' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          });
        });
        return { kind: 'accepted' };
      },
      async deliver() {
        return { landed: 'steered', inputId: 'i1', result: { kind: 'accepted' } };
      },
      async abort() {
        return { kind: 'accepted' };
      },
      async dispose() {},
    };

    let attempt = 0;
    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-s159-opt',
        runEpoch: 1,
        runtime: 'codex',
        cwd: '/tmp/worktree-s159',
        prompt: 'hello',
        name: 'Task #42',
      },
      {
        createClient: () => ({
          probeInstallation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/bin/codex',
            version: '1.0.0',
          }),
          openSession: async (_inst, options) => {
            seenOptions.push({ ...options });
            attempt += 1;
            if (attempt === 1) {
              throw new UnsupportedOptionError('nativeMemoryDefault', 'not supported');
            }
            if (attempt === 2) {
              throw new UnsupportedOptionError('endTurnProcessesOnAbort', 'not supported');
            }
            if (attempt === 3) {
              throw new UnsupportedOptionError('name', 'not supported');
            }
            return fakeSession;
          },
        }),
        append: async (input) => {
          for (const rec of input.records) appended.push({ kind: rec.kind, payload: rec.payload });
          return {
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            accepted: input.records.length,
            duplicates: 0,
            lastGlobalSeq: appended.length,
          };
        },
        reportStatus: async () => ({}),
        lifecycle: { keepaliveTtlMs: 0 },
      },
    );

    expect(result.status).toBe('completed');
    expect(seenOptions).toHaveLength(4);
    expect(seenOptions[0]?.nativeMemoryDefault).toBe('off');
    expect(seenOptions[0]?.endTurnProcessesOnAbort).toBe(true);
    expect(seenOptions[0]?.name).toBe('Task #42');
    expect(seenOptions[3]?.nativeMemoryDefault).toBeUndefined();
    expect(seenOptions[3]?.endTurnProcessesOnAbort).toBeUndefined();
    expect(seenOptions[3]?.name).toBeUndefined();
    const dropped = appended
      .filter(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: string })?.event === 'session_option_unsupported',
      )
      .map((r) => (r.payload as { option?: string }).option);
    expect(dropped).toEqual(['nativeMemoryDefault', 'endTurnProcessesOnAbort', 'name']);
  });

  test('classifyOarSessionError classifies all R15 typed OAR errors accurately', () => {
    const notFound = classifyOarSessionError(
      new SessionNotFoundError('sess-1', 'session not found', {
        method: 'thread/resume',
        native: {},
      }),
    );
    expect(notFound).toMatchObject({ code: 'session_not_found', recoverableByColdOpen: true });

    const archived = classifyOarSessionError(
      new SessionUnavailableError('sess-2', 'session is archived', {
        reason: 'archived',
        method: 'thread/resume',
        native: {},
      }),
    );
    expect(archived).toMatchObject({
      code: 'session_unavailable',
      reason: 'archived',
      recoverableByColdOpen: true,
    });

    const inUse = classifyOarSessionError(
      new SessionUnavailableError('sess-3', 'session is in use', {
        reason: 'in_use',
        method: 'oar/open',
        native: {},
      }),
    );
    expect(inUse).toMatchObject({
      code: 'session_unavailable',
      reason: 'in_use',
      recoverableByColdOpen: false,
    });

    const cwdErr = classifyOarSessionError(
      new ResumeCwdError('saved in another cwd', {
        sessionId: 'sess-4',
        requestedCwd: '/tmp/b',
        reason: 'other_cwd',
        savedCwd: '/tmp/a',
      }),
    );
    expect(cwdErr).toMatchObject({
      code: 'resume_cwd_mismatch',
      reason: 'other_cwd',
      recoverableByColdOpen: true,
    });

    const modelErr = classifyOarSessionError(
      new ModelConfirmationError('model mismatch', {
        requested: 'claude-opus-4',
        reported: 'claude-sonnet-4',
      }),
    );
    expect(modelErr).toMatchObject({
      code: 'model_confirmation_failed',
      recoverableByColdOpen: false,
    });

    const rtErr = classifyOarSessionError(new RuntimeFailureError('auth', 'token expired'));
    expect(rtErr).toMatchObject({
      code: 'runtime_failure',
      reason: 'auth',
      recoverableByColdOpen: false,
    });

    const exitedErr = classifyOarSessionError(
      new RuntimeFailureError(
        'runtime_exited',
        'The Antigravity process serving this session exited unexpectedly',
      ),
    );
    expect(exitedErr).toMatchObject({
      code: 'runtime_failure',
      reason: 'runtime_exited',
      recoverableByColdOpen: true,
    });
  });

  test('OarWorkerControl.withdraw delegates to session.withdraw(inputId) and maps clientMessageId', async () => {
    const withdrawSpy = vi.fn(async (_inputId: string) => ({ kind: 'accepted' as const }));
    const control = new OarWorkerControl();
    control.attach({
      id: 'native-s159-w',
      rawEvents: () => () => {},
      prompt: async () => ({ kind: 'accepted' }),
      deliver: async () => ({ landed: 'queued', inputId: 'i1', result: { kind: 'accepted' } }),
      withdraw: withdrawSpy,
      abort: async () => ({ kind: 'accepted' }),
      dispose: async () => {},
    });

    const outcome = await control.withdraw('client-msg-123');
    expect(outcome.kind).toBe('accepted');
    expect(withdrawSpy).toHaveBeenCalledTimes(1);
    expect(withdrawSpy.mock.calls[0]?.[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  });
});
