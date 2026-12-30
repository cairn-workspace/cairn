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
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarSession,
} from '../src/engine/adapter.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/pi',
  version: 'test',
};

function makeCallbacks() {
  const calls: string[] = [];
  const appends: StreamAppendRequest[] = [];
  let lastGlobalSeq = 0;
  const append = vi.fn((input: StreamAppendRequest): Promise<StreamAppendResponse> => {
    calls.push(
      `append:${input.records.map((r) => `${r.kind}:${(r.payload as { code?: string }).code ?? ''}`).join(',')}`,
    );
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
  const statuses: MachineOarSessionStatusBody[] = [];
  const reportStatus = vi.fn((input: MachineOarSessionStatusBody) => {
    calls.push(`status:${input.status}`);
    statuses.push(input);
    return Promise.resolve();
  });
  return { append, reportStatus, calls, appends, statuses };
}

describe('runOarWorkerSession runtime exit errors', () => {
  test('open throw appends runtime_exit error with stderr tail before failed status', async () => {
    const err = new Error(
      'Pi RPC exited: exit code 1; signal none\nstderr (tail):\nError: Model "anthropic-ultra/claude-sonnet-5-5" not found',
    );
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => {
        throw err;
      },
    };
    const { append, reportStatus, calls, appends } = makeCallbacks();

    const result = await runOarSession(
      {
        sessionId: 'sess-open-fail',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp/project',
      },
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
    const records = appends.flatMap((r) => r.records);
    const errorRecord = records.find((r) => r.kind === 'error');
    expect(errorRecord).toBeDefined();
    const payload = errorRecord?.payload as { code?: string; reason?: string } | undefined;
    expect(payload?.code).toBe('runtime_exit');
    expect(String(payload?.reason)).toContain('stderr (tail):');
    expect(String(payload?.reason)).toContain(
      'Model "anthropic-ultra/claude-sonnet-5-5" not found',
    );

    // error record appended before failed status report
    const appendIdx = calls.findIndex((c) => c.includes('runtime_exit'));
    const failedIdx = calls.indexOf('status:failed');
    expect(appendIdx).toBeGreaterThanOrEqual(0);
    expect(failedIdx).toBeGreaterThan(appendIdx);
  });

  test('prompt throw appends runtime_exit error with stderr tail before failed status', async () => {
    const err = new Error(
      'Pi RPC exited: exit code 1; signal none\nstderr (tail):\nError: Model "x/y" not found',
    );
    const session: OarRuntimeSession = {
      id: 'native-1',
      rawEvents: () => () => {},
      async prompt() {
        throw err;
      },
      async deliver(_input: string, _options?: DeliverOptions): Promise<DeliverResult> {
        throw err;
      },
      async abort(): Promise<ControlOutcome> {
        return { kind: 'accepted' } as unknown as ControlOutcome;
      },
      async dispose() {},
    };
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async (_installation: AvailableInstallation, _options: SessionOptions) =>
        session,
    };
    const { append, reportStatus, calls, appends } = makeCallbacks();

    const result = await runOarSession(
      {
        sessionId: 'sess-prompt-fail',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'hello',
        cwd: '/tmp/project',
      },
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
    const records = appends.flatMap((r) => r.records);
    const errors = records.filter((r) => r.kind === 'error');
    expect(errors.length).toBeGreaterThan(0);
    const exitError = errors.find((r) => (r.payload as { code?: string }).code === 'runtime_exit');
    expect(exitError).toBeDefined();
    const exitPayload = exitError?.payload as { code?: string; reason?: string } | undefined;
    expect(String(exitPayload?.reason)).toContain('stderr (tail):');
    const appendIdx = calls.findIndex((c) => c.includes('runtime_exit'));
    const failedIdx = calls.indexOf('status:failed');
    expect(appendIdx).toBeGreaterThanOrEqual(0);
    expect(failedIdx).toBeGreaterThan(appendIdx);
  });
});
