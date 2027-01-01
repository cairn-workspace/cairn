import type { AvailableInstallation } from '@botiverse/oar';
import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  OarWorkerControl,
  runOarWorkerSession,
} from '../src/engine/adapter.js';
import { ensureHostToolsReadyAfterOpen } from '../src/engine/adapter-host-tools-readiness.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/pi',
  version: 'test',
};

function makeCallbacks() {
  let lastGlobalSeq = 0;
  const append = vi.fn((input: StreamAppendRequest): Promise<StreamAppendResponse> => {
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
  return { append, reportStatus };
}

function makeFakeSession(id: string): OarRuntimeSession & {
  dispose: ReturnType<typeof vi.fn>;
  abort: ReturnType<typeof vi.fn>;
  prompt: ReturnType<typeof vi.fn>;
} {
  return {
    id,
    rawEvents: () => () => {},
    prompt: vi.fn().mockResolvedValue({ kind: 'accepted' }),
    deliver: vi.fn().mockResolvedValue({
      landed: 'prompted',
      inputId: 'in-1',
      result: { kind: 'accepted' },
    }),
    abort: vi.fn().mockResolvedValue({ kind: 'accepted' }),
    dispose: vi.fn().mockResolvedValue(undefined),
  };
}

describe('OAR worker cancel/dispose during open race', () => {
  test('abort arriving during probeInstallation skips openSession and settles control.abort()', async () => {
    let resolveProbe!: (value: AvailableInstallation) => void;
    const probePromise = new Promise<AvailableInstallation>((resolve) => {
      resolveProbe = resolve;
    });
    const openSession = vi.fn(async () => makeFakeSession('should-never-open'));
    const client: OarRuntimeClient = {
      probeInstallation: () => probePromise,
      openSession,
    };
    const control = new OarWorkerControl();
    const { append, reportStatus } = makeCallbacks();

    const runPromise = runOarWorkerSession(
      {
        sessionId: 'sess-abort-probe',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp/project',
      },
      {
        createClient: () => client,
        append,
        reportStatus,
        control,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
    );

    const abortPromise = control.abort();
    resolveProbe(INSTALLATION);

    const result = await runPromise;
    expect(result.status).toBe('failed');
    expect(openSession).not.toHaveBeenCalled();

    const settled = await Promise.race([
      abortPromise.then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 300)),
    ]);
    expect(settled).toBe('settled');
  });

  test('abort during openAttempt in ensureHostToolsReadyAfterOpen disposes session without waiting graceMs or reopening', async () => {
    const firstSession = makeFakeSession('sess-1');
    let resolveOpen!: (session: OarRuntimeSession) => void;
    const openPromise = new Promise<OarRuntimeSession>((resolve) => {
      resolveOpen = resolve;
    });
    const reopenAttempt = vi.fn(async () => makeFakeSession('sess-2'));
    const disposeSession = vi.fn(async (s: OarRuntimeSession) => {
      await s.dispose();
    });
    const onLifecyclePart = vi.fn();
    let aborted = false;
    let resolveAbort!: () => void;
    const abortSignalPromise = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });
    const waitForToolsListReady = vi.fn(() => new Promise<number | null>(() => {}));

    const readinessPromise = ensureHostToolsReadyAfterOpen({
      readiness: {
        resetOpenReadiness: () => {},
        lastToolsListCompletedAt: () => null,
        waitForToolsListReady,
      },
      openAttempt: () => openPromise,
      reopenAttempt,
      disposeSession,
      onLifecyclePart,
      readinessGraceMs: 5_000,
      maxReopenRetries: 2,
      isAborted: () => aborted,
      aborted: abortSignalPromise,
    });

    aborted = true;
    resolveAbort();
    resolveOpen(firstSession);

    const outcome = await Promise.race([
      readinessPromise.then(
        () => 'resolved',
        (err: unknown) => (err instanceof Error ? err.name : String(err)),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 400)),
    ]);

    expect(outcome).not.toBe('timeout');
    expect(outcome).not.toBe('HostToolsUnavailableError');
    expect(reopenAttempt).not.toHaveBeenCalled();
    expect(waitForToolsListReady).not.toHaveBeenCalled();
    expect(disposeSession).toHaveBeenCalledWith(firstSession);
    expect(onLifecyclePart).not.toHaveBeenCalled();
  });

  test('control.dispose() resolves when runOarWorkerSession fails before attaching a session', async () => {
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => {
        throw new Error('boom during open');
      },
    };
    const control = new OarWorkerControl();
    const { append, reportStatus } = makeCallbacks();

    const disposePromise = control.dispose();
    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-unattached-dispose',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp/project',
      },
      {
        createClient: () => client,
        append,
        reportStatus,
        control,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
    );

    expect(result.status).toBe('failed');
    const settled = await Promise.race([
      disposePromise.then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 300)),
    ]);
    expect(settled).toBe('settled');
  });

  test('abort arriving while openSession is in flight disposes opened session without starting a turn or reporting active', async () => {
    const opened = makeFakeSession('sess-in-flight');
    let resolveOpen!: (session: OarRuntimeSession) => void;
    const openSession = vi.fn(
      () =>
        new Promise<OarRuntimeSession>((resolve) => {
          resolveOpen = resolve;
        }),
    );
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession,
    };
    const control = new OarWorkerControl();
    const { append, reportStatus } = makeCallbacks();

    const runPromise = runOarWorkerSession(
      {
        sessionId: 'sess-abort-inflight',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp/project',
      },
      {
        createClient: () => client,
        append,
        reportStatus,
        control,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
    );

    await vi.waitFor(() => expect(openSession).toHaveBeenCalledTimes(1));
    const abortPromise = control.abort();
    resolveOpen(opened);

    const result = await runPromise;
    expect(result.status).toBe('failed');
    expect(opened.prompt).not.toHaveBeenCalled();
    expect(opened.abort).toHaveBeenCalledTimes(1);
    expect(opened.dispose).toHaveBeenCalledTimes(1);
    expect(reportStatus.mock.calls.some(([body]) => body.status === 'active')).toBe(false);

    const settled = await Promise.race([
      abortPromise.then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 300)),
    ]);
    expect(settled).toBe('settled');
  });

  test('abort arriving during waitForToolsListReady wakes immediately and disposes session without reopening', async () => {
    const firstSession = makeFakeSession('sess-grace-abort');
    const reopenAttempt = vi.fn(async () => makeFakeSession('sess-reopen-never'));
    const disposeSession = vi.fn(async (s: OarRuntimeSession) => {
      await s.dispose();
    });
    const onLifecyclePart = vi.fn();
    let aborted = false;
    let resolveAbort!: () => void;
    const abortSignalPromise = new Promise<void>((resolve) => {
      resolveAbort = resolve;
    });
    let resolveWaitStarted!: () => void;
    const waitStarted = new Promise<void>((resolve) => {
      resolveWaitStarted = resolve;
    });
    const waitForToolsListReady = vi.fn(() => {
      resolveWaitStarted();
      return new Promise<number | null>(() => {});
    });

    const readinessPromise = ensureHostToolsReadyAfterOpen({
      readiness: {
        resetOpenReadiness: () => {},
        lastToolsListCompletedAt: () => null,
        waitForToolsListReady,
      },
      openAttempt: async () => firstSession,
      reopenAttempt,
      disposeSession,
      onLifecyclePart,
      readinessGraceMs: 5_000,
      maxReopenRetries: 2,
      isAborted: () => aborted,
      aborted: abortSignalPromise,
    });

    await waitStarted;
    aborted = true;
    resolveAbort();

    const outcome = await Promise.race([
      readinessPromise.then(
        () => 'resolved',
        (err: unknown) => (err instanceof Error ? err.name : String(err)),
      ),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 400)),
    ]);

    expect(outcome).toBe('HostToolsOpenAbortedError');
    expect(reopenAttempt).not.toHaveBeenCalled();
    expect(disposeSession).toHaveBeenCalledWith(firstSession);
    expect(onLifecyclePart).not.toHaveBeenCalled();
  });
});
