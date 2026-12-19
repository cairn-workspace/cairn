import { describe, expect, test, vi } from 'vitest';
import {
  buildInterruptDeliverOptions,
  DEFAULT_INTERRUPT_STEER_MAX_WAIT_MS,
  forkOarRuntimeSession,
  forwardOarWorkerInputs,
  mapOarRawEvent,
  mergeDeliveredInputs,
  OAR_HARNESS_RUNTIME_IDS,
  type OarRuntimeClient,
  type OarRuntimeSession,
  OarStreamRecordPump,
  OarWorkerControl,
  OarWorkerInputSource,
  oarWorkerSessionOptions,
  openOarRuntimeSession,
  type RawEvent,
  resolveOarHarnessRuntime,
  runOarWorkerSession,
  type SessionOptions,
  UnsupportedOptionError,
} from '../src/index.js';

const AVAILABLE_INSTALLATION = {
  kind: 'available' as const,
  via: 'executable' as const,
  command: '/bin/fake-harness',
  version: '1.0.0',
};

function makeFakeSession(overrides: Partial<OarRuntimeSession> = {}): OarRuntimeSession {
  return {
    id: 'native-s249-1',
    rawEvents() {
      return () => {};
    },
    async prompt() {
      return { kind: 'accepted' };
    },
    async deliver() {
      return { landed: 'steered', inputId: 'in-1', result: { kind: 'accepted' } };
    },
    async abort() {
      return { kind: 'accepted' };
    },
    async dispose() {},
    ...overrides,
  };
}

describe('s249: OAR 0.154.0 safety, fork, diagnostics, interrupt & host-question capabilities', () => {
  test('(a)(b)(d)(f) oarWorkerSessionOptions defaults endTurnProcessesOnAbort, sessionLogUpload, modelRequests, and userQuestions and allows explicit opt-out', () => {
    const defaults = oarWorkerSessionOptions({ cwd: '/tmp/s249', runtime: 'codex' }, undefined);
    expect(defaults.endTurnProcessesOnAbort).toBe(true);
    expect(defaults.sessionLogUpload).toBe('off');
    expect(defaults.modelRequests).toBe('latest');
    expect(defaults.userQuestions).toBe('host');

    const optedOut = oarWorkerSessionOptions(
      {
        cwd: '/tmp/s249',
        runtime: 'codex',
        endTurnProcessesOnAbort: false,
        sessionLogUpload: false,
        modelRequests: false,
        userQuestions: false,
      },
      undefined,
    );
    expect(optedOut.endTurnProcessesOnAbort).toBeUndefined();
    expect(optedOut.sessionLogUpload).toBeUndefined();
    expect(optedOut.modelRequests).toBeUndefined();
    expect(optedOut.userQuestions).toBeUndefined();
  });

  test('(a)(b)(d)(f) openOarRuntimeSession strips all refused optional options cleanly across all 24 OAR harnesses without vendor whitelists', async () => {
    expect(OAR_HARNESS_RUNTIME_IDS.length).toBeGreaterThanOrEqual(24);
    for (const runtimeId of OAR_HARNESS_RUNTIME_IDS) {
      const runtime = resolveOarHarnessRuntime(runtimeId);
      const refused = runtime.refusedSessionOptions ?? {};
      const opts = oarWorkerSessionOptions({ cwd: '/tmp/s249', runtime: runtimeId }, undefined);
      const dropped: string[] = [];
      const fakeSession = makeFakeSession({ id: `native-${runtimeId}` });
      const client: OarRuntimeClient = {
        probeInstallation: async () => AVAILABLE_INSTALLATION,
        openSession: async (_inst, current) => {
          for (const key of [
            'endTurnProcessesOnAbort',
            'sessionLogUpload',
            'modelRequests',
            'userQuestions',
            'nativeMemoryDefault',
          ] as const) {
            if (key in current && key in refused) {
              throw new UnsupportedOptionError(key, `${runtimeId} refuses ${key}`);
            }
          }
          return fakeSession;
        },
      };
      const session = await openOarRuntimeSession(client, AVAILABLE_INSTALLATION, opts, (parts) => {
        for (const p of parts) {
          const opt = (p.payload as { option?: unknown }).option;
          if (typeof opt === 'string') dropped.push(opt);
        }
      });
      expect(session.id).toBe(`native-${runtimeId}`);
      for (const opt of dropped) {
        expect(opt in refused).toBe(true);
      }
    }
  });

  test('(c) oarWorkerSessionOptions wires resume + fork and forkOarRuntimeSession opens forked session or reports fork_unsupported without silently resuming source', async () => {
    const forkOpts = oarWorkerSessionOptions(
      {
        cwd: '/tmp/s249',
        resume: 'native-src-1',
        fork: { through: 'anchor-turn-2' },
      },
      undefined,
    );
    expect(forkOpts.resume).toBe('native-src-1');
    expect(forkOpts.fork).toEqual({ through: 'anchor-turn-2' });

    const seen: SessionOptions[] = [];
    const forkedSession = makeFakeSession({ id: 'native-fork-2' });
    const supportedClient: OarRuntimeClient = {
      probeInstallation: async () => AVAILABLE_INSTALLATION,
      openSession: async (_inst, opts) => {
        seen.push({ ...opts });
        if ('sessionLogUpload' in opts) {
          throw new UnsupportedOptionError('sessionLogUpload', 'unsupported');
        }
        return forkedSession;
      },
    };
    const okResult = await forkOarRuntimeSession({
      client: supportedClient,
      installation: AVAILABLE_INSTALLATION,
      sourceSessionId: 'native-src-1',
      through: 'anchor-turn-2',
      baseOptions: oarWorkerSessionOptions({ cwd: '/tmp/s249' }, undefined),
    });
    expect(okResult.ok).toBe(true);
    if (okResult.ok) {
      expect(okResult.session.id).toBe('native-fork-2');
      expect(okResult.droppedOptions).toEqual(['sessionLogUpload']);
    }
    expect(seen.at(-1)?.resume).toBe('native-src-1');
    expect(seen.at(-1)?.fork).toEqual({ through: 'anchor-turn-2' });

    let openCalls = 0;
    const unsupportedClient: OarRuntimeClient = {
      probeInstallation: async () => AVAILABLE_INSTALLATION,
      openSession: async () => {
        openCalls += 1;
        throw new UnsupportedOptionError('fork', 'harness does not support fork');
      },
    };
    const refusedResult = await forkOarRuntimeSession({
      client: unsupportedClient,
      installation: AVAILABLE_INSTALLATION,
      sourceSessionId: 'native-src-1',
      through: 'anchor-turn-2',
      baseOptions: oarWorkerSessionOptions({ cwd: '/tmp/s249' }, undefined),
    });
    expect(refusedResult).toMatchObject({ ok: false, code: 'fork_unsupported' });
    expect(openCalls).toBe(1);

    let precheckCalls = 0;
    const prechecked = await forkOarRuntimeSession({
      client: {
        probeInstallation: async () => AVAILABLE_INSTALLATION,
        openSession: async () => {
          precheckCalls += 1;
          return forkedSession;
        },
      },
      installation: AVAILABLE_INSTALLATION,
      sourceSessionId: 'native-src-1',
      baseOptions: oarWorkerSessionOptions({ cwd: '/tmp/s249' }, undefined),
      refusedSessionOptions: { fork: 'not implemented' },
    });
    expect(prechecked).toMatchObject({ ok: false, code: 'fork_unsupported' });
    expect(precheckCalls).toBe(0);
  });

  test('(c) runOarWorkerSession captures root turn_ended.forkAnchor on result', async () => {
    let observerRef: ((record: RawEvent) => void) | undefined;
    const session = makeFakeSession({
      id: 'native-anchor-1',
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
            sessionId: 'native-anchor-1',
            agentPath: [],
            body: {
              type: 'assistant',
              native: {},
              events: [
                {
                  kind: 'turn_ended',
                  outcome: { kind: 'completed' },
                  forkAnchor: 'anchor-uuid-99',
                },
              ],
            },
          });
        });
        return { kind: 'accepted' };
      },
    });
    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-anchor-1',
        runEpoch: 1,
        cwd: '/tmp/s249',
        prompt: 'hello',
      },
      {
        createClient: () => ({
          probeInstallation: async () => AVAILABLE_INSTALLATION,
          openSession: async () => session,
        }),
        append: async (input) => ({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          accepted: input.records.length,
          duplicates: 0,
          lastGlobalSeq: input.records.length,
        }),
        reportStatus: async () => ({}),
        lifecycle: { keepaliveTtlMs: 0 },
      },
    );
    expect(result.status).toBe('completed');
    expect(result.lastForkAnchor).toBe('anchor-uuid-99');
  });

  test('(d) OarWorkerControl.lastModelRequest delegates to session.lastModelRequest and returns null when unsupported', async () => {
    const control = new OarWorkerControl();
    expect(await control.lastModelRequest()).toBeNull();

    const sample = {
      at: '2026-12-15T19:00:00.000Z',
      format: 'anthropic-messages' as const,
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      body: { messages: [{ role: 'user', content: 'hi' }] },
    };
    const session = makeFakeSession({
      lastModelRequest: async () => sample,
    });
    control.attach(session);
    expect(await control.lastModelRequest()).toEqual(sample);
  });

  test('(e) buildInterruptDeliverOptions, mergeDeliveredInputs, and forwardOarWorkerInputs wire when:interrupt + maxWaitMs + merge', async () => {
    const merged = mergeDeliveredInputs([
      {
        inputId: 'id-1',
        input: 'first steer',
        images: [{ path: '/tmp/a.png', mediaType: 'image/png' }],
      },
      { inputId: 'id-2', input: 'second steer', origin: { kind: 'user' } },
    ]);
    expect(merged.input).toBe('first steer\n\nsecond steer');
    expect(merged.images).toHaveLength(1);

    const deliverOpts = buildInterruptDeliverOptions({ inputId: 'id-9' });
    expect(deliverOpts.when).toBe('interrupt');
    expect(deliverOpts.maxWaitMs).toBe(DEFAULT_INTERRUPT_STEER_MAX_WAIT_MS);
    expect(typeof deliverOpts.merge).toBe('function');

    const deliverSpy = vi.fn<OarRuntimeSession['deliver']>(async () => ({
      landed: 'steered' as const,
      inputId: 'id-9',
      result: { kind: 'accepted' as const },
    }));
    const session = makeFakeSession({ deliver: deliverSpy });
    const pump = new OarStreamRecordPump({
      sessionId: 'sess-int-1',
      runEpoch: 1,
      append: async (input) => ({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: input.records.length,
      }),
    });
    let sent = false;
    const inputs = new OarWorkerInputSource({
      async next() {
        if (sent) return null;
        sent = true;
        return {
          text: 'stop and pivot',
          clientMessageId: 'msg-int-1',
          interrupt: true,
          maxWaitMs: 2500,
        };
      },
    });
    await forwardOarWorkerInputs({
      session,
      pump,
      inputs,
      terminalSeen: new Promise(() => {}),
      isTerminal: () => false,
      rejectInput: () => {},
    });
    expect(deliverSpy).toHaveBeenCalledTimes(1);
    const [, passedOpts] = deliverSpy.mock.calls[0] ?? [];
    expect(passedOpts).toMatchObject({ when: 'interrupt', maxWaitMs: 2500 });
    expect(typeof passedOpts?.merge).toBe('function');
  });

  test('(f) mapOarRawEvent populates structured prompt via userQuestionOf and OarWorkerControl.answerQuestion delegates cleanly', async () => {
    const rawQuestion: RawEvent = {
      kind: 'request',
      seq: 3,
      receivedAt: 1700000000001,
      sessionId: 'native-q-1',
      agentPath: [],
      id: 'req-q-1',
      direction: 'toApp',
      body: {
        kind: 'native',
        type: 'item/tool/requestUserInput',
        native: {
          questions: [
            {
              id: 'env',
              header: 'Environment',
              question: 'Which environment?',
              options: [
                { label: 'staging', description: 'Staging cluster' },
                { label: 'prod', description: 'Production cluster' },
              ],
            },
          ],
        },
      },
    };
    const parts = mapOarRawEvent(rawQuestion);
    expect(parts).toHaveLength(1);
    expect(parts[0]?.kind).toBe('question');
    const payload = parts[0]?.payload as { prompt?: { questions?: unknown[] } } | undefined;
    expect(payload?.prompt?.questions).toHaveLength(1);

    const control = new OarWorkerControl();
    const unsupported = await control.answerQuestion('req-q-1', {
      kind: 'answered',
      answers: { env: { selected: ['staging'] } },
    });
    expect(unsupported).toMatchObject({
      kind: 'rejected',
      requestId: 'req-q-1',
      code: 'unsupported',
    });

    const answerSpy = vi.fn<NonNullable<OarRuntimeSession['answerQuestion']>>(async () => ({
      kind: 'answered' as const,
      requestId: 'req-q-1',
      seq: 4,
      response: {
        kind: 'response' as const,
        seq: 4,
        receivedAt: Date.now(),
        sessionId: 'native-q-1',
        agentPath: [],
        requestId: 'req-q-1',
        direction: 'toRuntime' as const,
        body: { kind: 'answered' as const, native: { ok: true } },
      },
    }));
    control.attach(makeFakeSession({ answerQuestion: answerSpy }));
    const answered = await control.answerQuestion('req-q-1', {
      kind: 'answered',
      answers: { env: { selected: ['staging'] } },
    });
    expect(answered.kind).toBe('answered');
    expect(answerSpy).toHaveBeenCalledWith('req-q-1', {
      kind: 'answered',
      answers: { env: { selected: ['staging'] } },
    });
  });

  test('(g) runOarWorkerSession shields transitional turn_ended(aborted) emitted during interrupt delivery', async () => {
    const observers = new Set<(record: RawEvent) => void>();
    const emit = (record: RawEvent) => {
      for (const observer of observers) observer(record);
    };
    let nextSeq = 0;
    const seq = () => ++nextSeq;
    let promptStarted = false;

    const session = makeFakeSession({
      id: 'native-int-shield',
      rawEvents(observer) {
        observers.add(observer);
        return () => observers.delete(observer);
      },
      async prompt() {
        promptStarted = true;
        return { kind: 'accepted' };
      },
      async deliver(text) {
        emit({
          kind: 'frame',
          seq: seq(),
          receivedAt: Date.now(),
          sessionId: 'native-int-shield',
          agentPath: [],
          body: {
            type: 'turn_ended',
            native: {},
            events: [{ kind: 'turn_ended', outcome: { kind: 'aborted' } }],
          },
        });
        await new Promise((resolve) => setTimeout(resolve, 15));
        setTimeout(() => {
          emit({
            kind: 'frame',
            seq: seq(),
            receivedAt: Date.now(),
            sessionId: 'native-int-shield',
            agentPath: [],
            body: {
              type: 'turn_ended',
              native: {},
              events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
            },
          });
        }, 10);
        return {
          landed: 'prompted',
          inputId: `id-${text.length}`,
          result: { kind: 'accepted' },
        };
      },
    });

    let sent = false;
    let releaseInput!: () => void;
    const waitInput = new Promise<void>((resolve) => {
      releaseInput = resolve;
    });
    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-worker-int-shield',
        runEpoch: 1,
        cwd: '/tmp/s249-int-shield',
        prompt: 'initial work',
      },
      {
        createClient: () => ({
          probeInstallation: async () => AVAILABLE_INSTALLATION,
          openSession: async () => session,
        }),
        append: async (input) => ({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          accepted: input.records.length,
          duplicates: 0,
          lastGlobalSeq: input.records.length,
        }),
        reportStatus: async () => {},
        inputs: {
          async next() {
            if (!promptStarted) {
              await waitInput;
            }
            if (sent) return null;
            sent = true;
            return {
              text: 'interrupt steer instruction',
              clientMessageId: 'msg-worker-int-1',
              interrupt: true,
              maxWaitMs: 500,
            };
          },
        },
        ...(setTimeout(() => releaseInput(), 10) ? {} : {}),
      },
    );

    expect(result.status).toBe('completed');
    expect(result.error).toBeUndefined();
  });
});
