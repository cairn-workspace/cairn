import {
  type OarRuntimeClient,
  type OarWorkerInput,
  type OarWorkerInputQueue,
  runOarWorkerSession,
} from '@cairn/oar-runtime';
import {
  type AcpRuntimeSession,
  createAcpOarClient,
  type HomeAcpRuntime,
} from '@cairn/oar-runtime/acp';
import { describe, expect, it } from 'vitest';
import {
  type AcpStreamRecordPart,
  mapAcpAgentExited,
  mapAcpTurnEnded,
} from '../src/harnesses/acp/translate.js';

function createFakeAcpFixture(opts?: {
  readonly autoCompleteFirstTurn?: boolean;
  readonly ignoreAbort?: boolean;
}) {
  let promptCount = 0;
  let disposeCalls = 0;
  let onRecord: ((part: AcpStreamRecordPart) => void) | undefined;
  let resolveTurn: ((r: { status: 'completed' | 'aborted' | 'failed' }) => void) | undefined;

  const acpSession: AcpRuntimeSession = {
    sessionId: 'acp-sess-exit-1',
    agentId: 'fake-acp',
    agentPid: undefined,
    capabilities: { images: false },
    prompt: () => {
      promptCount += 1;
      if (opts?.autoCompleteFirstTurn === true && promptCount === 1) {
        queueMicrotask(() => {
          onRecord?.(
            mapAcpTurnEnded({
              agentId: 'fake-acp',
              runtimeSessionId: 'acp-sess-exit-1',
              outcome: 'completed',
              stopReason: 'end_turn',
            }),
          );
        });
        return Promise.resolve({ status: 'completed', stopReason: 'end_turn' });
      }
      return new Promise((resolve) => {
        resolveTurn = resolve;
      });
    },
    setModel: async () => ({ ok: true }),
    setEffort: async () => ({ ok: true }),
    abort: async () => {
      if (opts?.ignoreAbort !== true) resolveTurn?.({ status: 'aborted' });
    },
    dispose: async () => {
      disposeCalls += 1;
    },
  };

  const fakeRuntime: HomeAcpRuntime = {
    catalog: async () => ({
      configVersion: 1,
      configPath: '/tmp/fake-acp.json',
      agents: [
        {
          agentId: 'fake-acp',
          name: 'Fake ACP',
          status: 'available',
          protocolVersion: 1,
          agentInfo: null,
          authMethods: [],
          capabilities: {
            loadSession: false,
            promptAudio: false,
            promptImage: false,
            promptEmbeddedContext: false,
            mcpHttp: false,
            mcpSse: false,
          },
          modes: null,
          configOptions: [],
          probedAt: Date.now(),
        },
      ],
    }),
    openSession: async (openOptions) => {
      onRecord = openOptions.events.onRecord;
      return acpSession;
    },
    invalidate: () => {},
  };

  return {
    client: createAcpOarClient(fakeRuntime) as OarRuntimeClient,
    emitExit: (code: number | null, signal: string | null) =>
      onRecord?.(
        mapAcpAgentExited({
          agentId: 'fake-acp',
          runtimeSessionId: 'acp-sess-exit-1',
          code,
          signal,
        }),
      ),
    getDisposeCalls: () => disposeCalls,
  };
}

const neverEndingQueue: OarWorkerInputQueue = {
  next: () => new Promise<OarWorkerInput | null>(() => {}),
};

describe('ACP unexpected agent_exited lifecycle handling', () => {
  it('marks kernel session exited on agent_exited and rejects subsequent prompts', async () => {
    const fixture = createFakeAcpFixture();
    const installation = await fixture.client.probeInstallation();
    expect(installation.kind).toBe('available');
    if (installation.kind !== 'available') return;

    const session = await fixture.client.openSession(installation, {
      cwd: '/tmp',
      model: 'fake-acp',
    });

    expect((await session.prompt('turn 1')).kind).toBe('accepted');
    expect((await session.deliver('queued turn 2')).landed).toBe('queued');

    fixture.emitExit(137, 'SIGKILL');

    const afterExit = await session.prompt('turn 3 after crash');
    expect(afterExit.kind).toBe('rejected');
    if (afterExit.kind === 'rejected') {
      expect(afterExit.code).toBe('runtime_exited');
    }

    await session.dispose();
    expect(fixture.getDisposeCalls()).toBe(1);
  });

  it('wakes holdWarmIdle and disposes immediately when ACP child crashes while warm_idle', async () => {
    const fixture = createFakeAcpFixture({ autoCompleteFirstTurn: true });
    const statuses: string[] = [];
    let notifyWarmIdle!: () => void;
    const warmIdleReached = new Promise<void>((resolve) => {
      notifyWarmIdle = resolve;
    });

    const runPromise = runOarWorkerSession(
      {
        sessionId: 'sess-warm-crash',
        runEpoch: 1,
        runtime: 'acp',
        model: 'fake-acp',
        cwd: '/tmp',
        prompt: 'hello',
      },
      {
        createClient: () => fixture.client,
        inputs: neverEndingQueue,
        lifecycle: { keepaliveTtlMs: 60_000 },
        append: async () => ({
          sessionId: 'sess-warm-crash',
          runEpoch: 1,
          accepted: 1,
          duplicates: 0,
          lastGlobalSeq: 1,
        }),
        reportStatus: async (body) => {
          statuses.push(body.status);
          if (body.status === 'warm_idle') notifyWarmIdle();
        },
      },
    );

    await warmIdleReached;
    fixture.emitExit(1, null);

    const result = await Promise.race([
      runPromise,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ]);

    expect(result).not.toBe('timeout');
    if (result !== 'timeout') {
      expect(result.status).toBe('completed');
    }
    expect(statuses).toContain('warm_idle');
    expect(statuses.at(-1)).toBe('disposed');
    expect(fixture.getDisposeCalls()).toBe(1);
  });

  it('fails an active ACP worker session immediately when agent_exited arrives without turn_ended', async () => {
    const fixture = createFakeAcpFixture();
    const statuses: string[] = [];
    let notifyActive!: () => void;
    const activeReached = new Promise<void>((resolve) => {
      notifyActive = resolve;
    });

    const runPromise = runOarWorkerSession(
      {
        sessionId: 'sess-active-crash',
        runEpoch: 1,
        runtime: 'acp',
        model: 'fake-acp',
        cwd: '/tmp',
        prompt: 'do work',
      },
      {
        createClient: () => fixture.client,
        append: async () => ({
          sessionId: 'sess-active-crash',
          runEpoch: 1,
          accepted: 1,
          duplicates: 0,
          lastGlobalSeq: 1,
        }),
        reportStatus: async (body) => {
          statuses.push(body.status);
          if (body.status === 'active') notifyActive();
        },
      },
    );

    await activeReached;
    fixture.emitExit(null, 'SIGKILL');

    const result = await Promise.race([
      runPromise,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ]);

    expect(result).not.toBe('timeout');
    if (result !== 'timeout') {
      expect(result.status).toBe('failed');
      expect(result.error).toContain('SIGKILL');
    }
    expect(statuses.at(-1)).toBe('failed');
    expect(fixture.getDisposeCalls()).toBe(1);
  });

  it('unblocks an in-flight abort settlement wait immediately on agent_exited', async () => {
    const fixture = createFakeAcpFixture({ ignoreAbort: true });
    const installation = await fixture.client.probeInstallation();
    expect(installation.kind).toBe('available');
    if (installation.kind !== 'available') return;

    const session = await fixture.client.openSession(installation, {
      cwd: '/tmp',
      model: 'fake-acp',
    });

    await session.prompt('stuck turn');
    const abortPromise = session.abort();
    setTimeout(() => fixture.emitExit(137, 'SIGKILL'), 20);

    const outcome = await Promise.race([
      abortPromise,
      new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 1000)),
    ]);

    expect(outcome).not.toBe('timeout');
    if (outcome !== 'timeout') {
      expect(outcome.kind).toBe('rejected');
      if (outcome.kind === 'rejected') {
        expect(outcome.code).toBe('runtime_exited');
      }
    }

    await session.dispose();
  });
});
