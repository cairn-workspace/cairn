import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  SessionOptions,
} from '@botiverse/oar';
import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  forkOarRuntimeSession,
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarSession,
} from '../src/engine/adapter.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/opencode',
  version: 'test',
};

function makeCallbacks() {
  const appends: StreamAppendRequest[] = [];
  let lastGlobalSeq = 0;
  const append = vi.fn((input: StreamAppendRequest): Promise<StreamAppendResponse> => {
    appends.push(input);
    lastGlobalSeq += input.records.length;
    return Promise.resolve({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      accepted: input.records.length,
      duplicates: 0,
      lastGlobalSeq,
    });
  });
  const reportStatus = vi.fn((_input: MachineOarSessionStatusBody) => Promise.resolve());
  return { append, reportStatus, appends };
}

function makeCompletingSession(id = 'native-ok'): OarRuntimeSession {
  const listeners = new Set<
    NonNullable<OarRuntimeSession['streamParts']> extends (cb: infer C) => unknown ? C : never
  >();
  return {
    id,
    rawEvents() {
      return () => {};
    },
    streamParts(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      for (const listener of listeners) {
        listener([], { status: 'completed' });
      }
      return { kind: 'accepted', requestId: 'req-1' };
    },
    async deliver(_input: string, _options?: DeliverOptions): Promise<DeliverResult> {
      throw new Error('unexpected deliver');
    },
    async abort(): Promise<ControlOutcome> {
      throw new Error('unexpected abort');
    },
    async dispose() {},
  };
}

describe('runOarWorkerSession transient connection retry', () => {
  test('retries Connection closed during openSession and succeeds without runtime_exit', async () => {
    let openAttempts = 0;
    const sleepCalls: number[] = [];
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => {
        openAttempts += 1;
        if (openAttempts < 3) throw new Error('Connection closed');
        return makeCompletingSession();
      },
    };
    const { append, reportStatus, appends } = makeCallbacks();
    const result = await runOarSession(
      { sessionId: 's1', runEpoch: 1, runtime: 'opencode', prompt: 'hi', cwd: '/tmp/p' },
      {
        createClient: () => client,
        append,
        reportStatus,
        retryBaseMs: 10,
        retryMaxMs: 50,
        sleep: async (ms) => {
          sleepCalls.push(ms);
        },
      },
    );
    expect(result.status).toBe('completed');
    expect(openAttempts).toBe(3);
    expect(sleepCalls).toEqual([10, 20]);
    expect(appends.flatMap((r) => r.records).some((r) => r.kind === 'error')).toBe(false);
  });

  test('retries Connection closed during direct-resume reopenSession without cold fallback', async () => {
    let reopenAttempts = 0;
    let openAttempts = 0;
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => {
        openAttempts += 1;
        return makeCompletingSession('cold');
      },
    };
    const { append, reportStatus, appends } = makeCallbacks();
    const result = await runOarSession(
      { sessionId: 's2', runEpoch: 2, runtime: 'opencode', prompt: 'go', cwd: '/tmp/p' },
      {
        createClient: () => client,
        append,
        reportStatus,
        retryBaseMs: 5,
        retryMaxMs: 20,
        sleep: async () => {},
        lifecycle: {
          persistedState: {
            sessionId: 's2',
            phase: 'disposed',
            runEpoch: 1,
            lastAckedGlobalSeq: 0,
            nativeSessionId: 'native-prev',
            nextOarSeq: 4,
            cleanupPending: false,
          },
          reopenSession: async (nativeSessionId) => {
            reopenAttempts += 1;
            if (reopenAttempts === 1) throw new Error('Connection closed');
            return makeCompletingSession(nativeSessionId);
          },
        },
      },
    );
    expect(result.status).toBe('completed');
    expect(reopenAttempts).toBe(2);
    expect(openAttempts).toBe(0);
    expect(
      appends
        .flatMap((r) => r.records)
        .some(
          (r) =>
            r.kind === 'lifecycle' && (r.payload as { event?: string }).event === 'resume_fallback',
        ),
    ).toBe(false);
  });

  test('does not retry non-transient runtime exit errors on openSession', async () => {
    let openAttempts = 0;
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => {
        openAttempts += 1;
        throw new Error('Pi RPC exited: exit code 1; Model not found');
      },
    };
    const { append, reportStatus } = makeCallbacks();
    const result = await runOarSession(
      { sessionId: 's3', runEpoch: 1, runtime: 'pi', prompt: 'hi', cwd: '/tmp/p' },
      {
        createClient: () => client,
        append,
        reportStatus,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
    );
    expect(result.status).toBe('failed');
    expect(openAttempts).toBe(1);
  });

  test('fails with runtime_exit after exhausting bounded retries on persistent Connection closed', async () => {
    let openAttempts = 0;
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => {
        openAttempts += 1;
        throw new Error('Connection closed');
      },
    };
    const { append, reportStatus, appends } = makeCallbacks();
    const result = await runOarSession(
      { sessionId: 's4', runEpoch: 1, runtime: 'opencode', prompt: 'hi', cwd: '/tmp/p' },
      {
        createClient: () => client,
        append,
        reportStatus,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
    );
    expect(result.status).toBe('failed');
    expect(openAttempts).toBe(3);
    const exitErr = appends
      .flatMap((r) => r.records)
      .find((r) => r.kind === 'error' && (r.payload as { code?: string }).code === 'runtime_exit');
    expect((exitErr?.payload as { reason?: string } | undefined)?.reason).toBe('Connection closed');
  });

  test('retries transient Connection closed in forkOarRuntimeSession', async () => {
    let openAttempts = 0;
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async (_inst: AvailableInstallation, _opts: SessionOptions) => {
        openAttempts += 1;
        if (openAttempts === 1) throw new Error('Connection closed');
        return makeCompletingSession('forked-1');
      },
    };
    const forked = await forkOarRuntimeSession({
      client,
      installation: INSTALLATION,
      sourceSessionId: 'src-1',
      baseOptions: { cwd: '/tmp/p' },
      retryBaseMs: 0,
      retryMaxMs: 0,
      sleep: async () => {},
    });
    expect(forked.ok).toBe(true);
    expect(openAttempts).toBe(2);
  });
});
