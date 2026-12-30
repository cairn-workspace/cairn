import { describe, expect, test } from 'vitest';
import {
  mapOarRawEvent,
  type OarRuntimeSession,
  OarWorkerControl,
  type RawEvent,
  runOarWorkerSession,
} from '../src/index.js';

const AVAILABLE = {
  kind: 'available' as const,
  via: 'executable' as const,
  command: '/bin/fake-harness',
  version: '1.0.0',
};

const NO_ACTIVE_TURN = {
  kind: 'rejected' as const,
  code: 'no_active_turn' as const,
  reason: 'turn ended before cancellation was sent',
};

function makeFakeSession(overrides: Partial<OarRuntimeSession> = {}): OarRuntimeSession {
  return {
    id: 'native-race-1',
    rawEvents: () => () => {},
    prompt: async () => ({ kind: 'accepted' }),
    deliver: async () => ({ landed: 'prompted', inputId: 'in-1', result: { kind: 'accepted' } }),
    abort: async () => ({ kind: 'accepted' }),
    dispose: async () => {},
    ...overrides,
  };
}

function makeTurnEnd(seq: number, sessionId: string): RawEvent {
  return {
    kind: 'frame',
    seq,
    receivedAt: Date.now(),
    sessionId,
    agentPath: [],
    body: {
      type: 'turn_ended',
      native: {},
      events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
    },
  };
}

describe('OAR no_active_turn cancellation race handling (#8583)', () => {
  test('treats no_active_turn response during restart/late abort as benign settled state', async () => {
    const observers = new Set<(record: RawEvent) => void>();
    const emit = (r: RawEvent) => {
      for (const obs of observers) obs(r);
    };
    let n = 0;
    const appended: Array<{ kind: string; code?: unknown }> = [];

    const session = makeFakeSession({
      rawEvents(obs) {
        observers.add(obs);
        return () => observers.delete(obs);
      },
      async prompt() {
        queueMicrotask(() => {
          emit({
            kind: 'request',
            seq: ++n,
            receivedAt: Date.now(),
            sessionId: 'native-race-1',
            agentPath: [],
            id: 'interrupt-1',
            direction: 'toRuntime',
            body: { kind: 'abort' },
          });
          emit({
            kind: 'response',
            seq: ++n,
            receivedAt: Date.now(),
            sessionId: 'native-race-1',
            agentPath: [],
            requestId: 'interrupt-1',
            body: NO_ACTIVE_TURN,
          });
          emit(makeTurnEnd(++n, 'native-race-1'));
        });
        return { kind: 'accepted' };
      },
    });

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-restart',
        runtime: 'claude',
        runEpoch: 1,
        cwd: '/tmp/no-active-turn-restart',
        prompt: 'work',
      },
      {
        createClient: () => ({
          probeInstallation: async () => AVAILABLE,
          openSession: async () => session,
        }),
        append: async (input) => {
          for (const rec of input.records) {
            const p = rec.payload as { code?: unknown } | undefined;
            appended.push({ kind: rec.kind, code: p?.code });
          }
          return {
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            accepted: input.records.length,
            duplicates: 0,
            lastGlobalSeq: input.records.length,
          };
        },
        reportStatus: async () => {},
      },
    );

    expect(result).toMatchObject({ status: 'completed' });
    expect(result.error).toBeUndefined();
    expect(appended.filter((r) => r.kind === 'error')).toEqual([]);
    expect(appended.some((r) => r.kind === 'lifecycle' && r.code === 'no_active_turn')).toBe(true);
  });

  test('continues interrupt steer cleanly when abort races turn completion with no_active_turn', async () => {
    const observers = new Set<(record: RawEvent) => void>();
    const records: RawEvent[] = [];
    const emit = (r: RawEvent) => {
      records.push(r);
      for (const obs of observers) obs(r);
    };
    let n = 0;
    let running = true;
    let deliverCount = 0;
    let releaseInput!: () => void;
    const waitInput = new Promise<void>((resolve) => {
      releaseInput = resolve;
    });

    const session = makeFakeSession({
      id: 'native-steer-race',
      status: () => ({ value: running ? { kind: 'running', sinceSeq: 0 } : { kind: 'idle' } }),
      records: () => records,
      steer: async () => ({ kind: 'accepted' }),
      rawEvents(obs) {
        observers.add(obs);
        return () => observers.delete(obs);
      },
      async prompt() {
        setTimeout(() => releaseInput(), 10);
        return { kind: 'accepted' };
      },
      async abort() {
        running = false;
        emit({
          kind: 'request',
          seq: ++n,
          receivedAt: Date.now(),
          sessionId: 'native-steer-race',
          agentPath: [],
          id: 'interrupt-steer-1',
          direction: 'toRuntime',
          body: { kind: 'abort' },
        });
        emit({
          kind: 'response',
          seq: ++n,
          receivedAt: Date.now(),
          sessionId: 'native-steer-race',
          agentPath: [],
          requestId: 'interrupt-steer-1',
          body: NO_ACTIVE_TURN,
        });
        emit(makeTurnEnd(++n, 'native-steer-race'));
        return NO_ACTIVE_TURN;
      },
      async deliver(text) {
        deliverCount += 1;
        running = true;
        setTimeout(() => {
          running = false;
          emit(makeTurnEnd(++n, 'native-steer-race'));
        }, 10);
        return {
          landed: 'prompted',
          inputId: `steer-${text.length}`,
          result: { kind: 'accepted' },
        };
      },
    });

    let sent = false;
    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-steer',
        runtime: 'claude',
        runEpoch: 1,
        cwd: '/tmp/no-active-turn-steer',
        prompt: 'init',
      },
      {
        createClient: () => ({
          probeInstallation: async () => AVAILABLE,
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
            await waitInput;
            if (sent) return null;
            sent = true;
            return {
              text: 'steer after race',
              clientMessageId: 'msg-steer-1',
              interrupt: true,
              maxWaitMs: 500,
            };
          },
        },
      },
    );

    expect({ deliverCount, status: result.status, error: result.error }).toEqual({
      deliverCount: 1,
      status: 'completed',
      error: undefined,
    });
    expect(result.status).toBe('completed');
    expect(result.error).toBeUndefined();
  });

  test('OarWorkerControl.abort normalizes no_active_turn to accepted while preserving other rejections', async () => {
    const controlSettled = new OarWorkerControl();
    controlSettled.attach(makeFakeSession({ abort: async () => NO_ACTIVE_TURN }));
    await expect(controlSettled.abort()).resolves.toEqual({ kind: 'accepted' });

    const controlBusy = new OarWorkerControl();
    controlBusy.attach(
      makeFakeSession({
        abort: async () => ({ kind: 'rejected', code: 'busy', reason: 'compacting' }),
      }),
    );
    await expect(controlBusy.abort()).resolves.toEqual({
      kind: 'rejected',
      code: 'busy',
      reason: 'compacting',
    });
  });

  test('mapOarRawEvent maps no_active_turn to lifecycle control_settled and keeps other rejections as error', () => {
    const base = {
      kind: 'response' as const,
      seq: 1,
      receivedAt: 1_000,
      sessionId: 'native-1',
      agentPath: [] as readonly string[],
      requestId: 'interrupt-1',
    };

    const settled = mapOarRawEvent({ ...base, body: NO_ACTIVE_TURN });
    expect(settled).toHaveLength(1);
    expect(settled[0]?.kind).toBe('lifecycle');
    expect(settled[0]?.payload).toMatchObject({ event: 'control_settled', code: 'no_active_turn' });

    const rejected = mapOarRawEvent({
      ...base,
      body: { kind: 'rejected', code: 'busy', reason: 'active' },
    });
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.kind).toBe('error');
    expect(rejected[0]?.payload).toMatchObject({ event: 'control_rejected', code: 'busy' });
  });
});
