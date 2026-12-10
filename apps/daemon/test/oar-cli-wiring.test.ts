import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  Frame,
  RawEvent,
  RequestRecord,
  ResponseRecord,
} from '@botiverse/oar';
import {
  MIN_SUPPORTED_RUNNER_PROTOCOL,
  osPlatformOf,
  parseReportedCapabilities,
  RUNNER_PROTOCOL_VERSION,
  runnerOutOfWindow,
  type StreamAppendRequest,
} from '@cairn/shared';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { buildOarWorkerRuntime, foregroundRunnerOptions } from '../src/cli.js';
import type { DaemonConfig } from '../src/config.js';
import type { DaemonLogger } from '../src/log.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import type { HostToolDefinition } from '../src/runtime/oar/mcp.js';
import { OAR_PRESENCE_PROBE_GRACE_MS } from '../src/runtime/oar/presence-capabilities.js';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/runtime/oar/worker-adapter.js';
import type { WorkerPersistedState } from '../src/runtime/oar/worker-lifecycle.js';
import { statePaths } from '../src/state.js';
import { testTempDir } from './test-temp-dir.js';

/** A minimal conforming OAR runtime session that completes immediately on prompt. */
class InstantOarSession implements OarRuntimeSession {
  readonly id: string;
  readonly promptCalls: string[] = [];
  disposed = false;
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor(id: string) {
    this.id = id;
  }

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<ControlOutcome> {
    this.promptCalls.push(input);
    const request: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.nextSeq++,
      receivedAt: 1,
      kind: 'request',
      id: 'prompt-1',
      direction: 'toRuntime',
      body: { kind: 'prompt', input },
    };
    this.observer?.(request);
    const response: ResponseRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.nextSeq++,
      receivedAt: 1,
      kind: 'response',
      requestId: request.id,
      body: { kind: 'accepted' },
    };
    this.observer?.(response);
    const frame: Frame = {
      sessionId: this.id,
      agentPath: [],
      seq: this.nextSeq++,
      receivedAt: 1,
      kind: 'frame',
      body: {
        type: 'fake/frame',
        native: { fake: true },
        events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
      },
    };
    this.observer?.(frame);
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const inputId = options?.inputId ?? 'deliver-1';
    const outcome = await this.prompt(input);
    return outcome.kind === 'rejected'
      ? { landed: 'rejected', inputId, code: outcome.code, reason: outcome.reason, result: outcome }
      : { landed: 'prompted', inputId, result: outcome };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

function noopLogger(): DaemonLogger {
  return {
    raw: () => {},
    prefixed: () => {},
    supervisor: () => {},
    machine: () => {},
    step: () => {},
    workspace: () => {},
    recover: () => {},
    wake: () => {},
    mcp: () => {},
    skills: () => {},
    gate: () => {},
    trust: () => {},
  };
}

function testConfig(home: string): DaemonConfig {
  return {
    serverUrl: 'http://server',
    name: 'runner-test',
    home,
    workspacesDir: join(home, 'workspaces'),
    foreground: true,
    skillsDir: join(home, 'skills'),
    mcpConfigPath: join(home, 'mcp.json'),
    hookTimeoutMs: 1_000,
  };
}

describe('daemon CLI OAR worker wiring', () => {
  test('builds a live adapter that runs the real worker session with a private host-tools bridge', () => {
    const home = testTempDir('oar-cli-worker-');
    const tools: HostToolDefinition[] = [
      {
        name: 'probe_echo',
        description: 'Echo probe text',
        inputSchema: { type: 'object', properties: {} },
        invoke: () => 'ok',
      },
    ];

    const worker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
      tools,
    });

    // The dispatcher must run the real adapter, not a placeholder that silently no-ops.
    expect(worker.runSession).toBe(runOarWorkerSession);
    expect(worker.adapter.hostToolsBridge).toEqual({
      directory: join(home, 'oar', 'host-tools'),
      tools,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
  });

  test('foreground runner options hand a live worker adapter and spawnable bridge to connectOarMachineRunner', () => {
    const home = testTempDir('oar-cli-runner-');
    const paths = statePaths(home, join(home, 'workspaces'));
    const config = testConfig(home);

    const options = foregroundRunnerOptions({
      config,
      paths,
      logger: noopLogger(),
      signal: new AbortController().signal,
      probeCapabilities: async () => ({}),
    });

    expect(options.config).toBe(config);
    expect(options.paths).toBe(paths);
    expect(options.worker).toBeDefined();
    expect(options.worker?.runSession).toBe(runOarWorkerSession);
    const bridge = options.worker?.adapter?.hostToolsBridge;
    expect(bridge).toBeDefined();
    expect(bridge?.directory).toBe(join(home, 'oar', 'host-tools'));
    expect(bridge?.runnerCommand).toBe(process.execPath);
    // The same CLI entrypoint is respawned as the credential-free stdio bridge.
    expect(bridge?.runnerArgs?.at(-1)).toBe('mcp-bridge');
    expect(bridge?.runnerArgs).toContain(process.argv[1]);
    const sessionTools = bridge?.createTools?.({
      sessionId: 'session-cwd-binding',
      runEpoch: 1,
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
    });
    expect(sessionTools?.map((tool) => tool.name)).toEqual([
      'ask_user',
      'request_approval',
      'attach_file',
      'get_secret',
    ]);
  });

  test('the wired runSession drives the real worker through OarWorkerLifecycle with ack persistence', async () => {
    const home = testTempDir('oar-cli-lifecycle-');
    const worker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
    const session = new InstantOarSession('agy-native-cli');
    const client: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/opt/agy',
        version: '1.5.25',
      }),
      openSession: async () => session,
    };
    const persisted: WorkerPersistedState[] = [];
    const transitions: string[] = [];
    let lastGlobalSeq = 0;

    const result = await worker.runSession(
      {
        sessionId: 'session-cli',
        runEpoch: 1,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
        clientMessageId: 'client-cli',
      },
      {
        ...worker.adapter,
        createClient: () => client,
        append: async (input) => {
          lastGlobalSeq += input.records.length;
          return {
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            accepted: input.records.length,
            duplicates: 0,
            lastGlobalSeq,
          };
        },
        reportStatus: async () => undefined,
        lifecycle: {
          persist: (state) => persisted.push(state),
          onTransition: (transition) => transitions.push(`${transition.from}->${transition.to}`),
        },
      },
    );

    expect(result).toMatchObject({ status: 'completed', unackedRecords: [] });
    expect(session.promptCalls).toEqual(['Inspect the repository']);
    // The CLI-wired runner, not a test harness, exercised the lifecycle transitions.
    expect(transitions).toEqual(['active->warm_idle', 'warm_idle->disposed']);
    expect(persisted.some((state) => state.lastAckedGlobalSeq > 0)).toBe(true);
    expect(persisted.at(-1)).toMatchObject({ phase: 'disposed', cleanupPending: false });
    expect(session.disposed).toBe(true);
  });

  test('a fresh buildOarWorkerRuntime restores durable state without an injected lifecycle', async () => {
    const home = makeTestTempDir('oar-cli-durable-');
    onTestFinished(() => {
      releaseTestTempDir(home);
    });
    let coldOpens = 0;
    let globalSeq = 0;
    const openedIds: string[] = [];
    const appends: { runEpoch: number; count: number }[] = [];
    const client: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/opt/agy',
        version: '1.5.25',
      }),
      openSession: async (_installation, options) => {
        const id = options.resume ?? `agy-cold-${coldOpens++}`;
        openedIds.push(id);
        return new InstantOarSession(id);
      },
    };
    const append = async (input: StreamAppendRequest) => {
      appends.push({ runEpoch: input.runEpoch, count: input.records.length });
      globalSeq += input.records.length;
      return {
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: globalSeq,
      };
    };
    const reportStatus = async () => undefined;
    const dispatch = {
      sessionId: 'session-durable',
      runEpoch: 5,
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
      clientMessageId: 'client-durable',
    };

    const firstWorker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
    const first = await firstWorker.runSession(dispatch, {
      ...firstWorker.adapter,
      createClient: () => client,
      append,
      reportStatus,
    });
    expect(first).toMatchObject({ status: 'completed', runtimeSessionId: 'agy-cold-0' });

    const statePath = join(
      home,
      'oar',
      'lifecycle',
      `worker-${encodeURIComponent(dispatch.sessionId)}.json`,
    );
    expect(existsSync(statePath)).toBe(true);
    expect(statSync(statePath).mode & 0o777).toBe(0o600);
    const firstState = JSON.parse(readFileSync(statePath, 'utf8')) as WorkerPersistedState;
    expect(firstState).toMatchObject({
      sessionId: dispatch.sessionId,
      nativeSessionId: 'agy-cold-0',
      phase: 'disposed',
      runEpoch: 5,
      cleanupPending: false,
    });
    expect(firstState.nextOarSeq).toBeGreaterThan(0);

    // The runner restarts into a brand-new wiring with the same home and no lifecycle injected.
    const secondWorker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
    const second = await secondWorker.runSession(dispatch, {
      ...secondWorker.adapter,
      createClient: () => client,
      append,
      reportStatus,
    });

    expect(second).toMatchObject({ status: 'completed', runtimeSessionId: 'agy-cold-0' });
    // The first run used the dispatched epoch 5; the restored run resumed into epoch 6.
    expect(appends[0]?.runEpoch).toBe(5);
    expect(appends.at(-1)?.runEpoch).toBe(6);
    const secondState = JSON.parse(readFileSync(statePath, 'utf8')) as WorkerPersistedState;
    expect(secondState).toMatchObject({
      phase: 'disposed',
      runEpoch: 6,
      nativeSessionId: 'agy-cold-0',
    });
    expect(secondState.lastAckedGlobalSeq).toBeGreaterThan(firstState.lastAckedGlobalSeq);
    // The second run cold-opened a throwaway session, then reopened the persisted native one.
    expect(openedIds).toEqual(['agy-cold-0', 'agy-cold-1', 'agy-cold-0']);
  });
});

function sseFrame(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

describe('foreground runner presence', () => {
  test('posts the first presence within the probe grace even when probeCapabilities never settles', async () => {
    const home = testTempDir('oar-cli-presence-never-settles-');
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: 'c'.repeat(64), teamId: 'team-1', serverUrl: 'http://server' })}\n`,
    );
    const presenceBodies: Array<{ capabilities?: Record<string, unknown> }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.pathname === '/api/machine/presence') {
        presenceBodies.push(
          JSON.parse(String(init?.body)) as {
            capabilities?: Record<string, unknown>;
          },
        );
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/offline') return Response.json({ applied: true });
      if (url.pathname === '/api/machine/stream') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
            );
            init?.signal?.addEventListener(
              'abort',
              () => {
                try {
                  controller.close();
                } catch {}
              },
              { once: true },
            );
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    };
    const paths = statePaths(home, join(home, 'workspaces'));
    const options = foregroundRunnerOptions({
      config: testConfig(home),
      paths,
      logger: noopLogger(),
      signal: new AbortController().signal,
      probeCapabilities: () => new Promise<never>(() => {}),
    });

    const runner = await connectOarMachineRunner({
      ...options,
      fetchImpl,
      release: {
        version: '0.1.1300',
        autoUpdate: () => ({ supported: false, state: 'unsupported', reason: 'development' }),
      },
    });
    try {
      await vi.waitFor(() => expect(presenceBodies.length).toBeGreaterThanOrEqual(1), {
        timeout: OAR_PRESENCE_PROBE_GRACE_MS + 1_000,
        interval: 10,
      });
    } finally {
      await runner.dispose();
    }

    const reported = presenceBodies[0]?.capabilities;
    expect(reported).toMatchObject({
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerReleaseVersion: '0.1.1300',
      runnerAutoUpdate: { supported: false, state: 'unsupported', reason: 'development' },
    });
    expect(reported).not.toHaveProperty('antigravity');
    expect(reported).not.toHaveProperty('codexLogin');
    expect(reported).not.toHaveProperty('devin');
  });

  test('the first presence reports the runner protocol, release, self-update state, platform and runtime probes', async () => {
    // A stamped release on a desktop-bundled install: the shape the MacBook runner reports.
    vi.stubEnv('CAIRN_RUNNER_RELEASE_VERSION', '0.1.1300');
    vi.stubEnv('CAIRN_DESKTOP_BUNDLED', '1');
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const home = testTempDir('oar-cli-presence-');
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: 'c'.repeat(64), teamId: 'team-1', serverUrl: 'http://server' })}\n`,
    );
    const presenceBodies: Array<{ capabilities?: unknown }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/machine/credential/bind') return Response.json({ ok: true });
      if (url.pathname === '/api/machine/credential/challenge') {
        return Response.json({ challenge: 'challenge-1' });
      }
      if (url.pathname === '/api/machine/credential/token') {
        return Response.json({ token: 'cmt1.machine-1.1.sig', expiresInMs: 600_000 });
      }
      if (url.pathname === '/api/machine/presence') {
        presenceBodies.push(JSON.parse(String(init?.body)) as { capabilities?: unknown });
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/offline') return Response.json({ applied: true });
      if (url.pathname === '/api/machine/stream') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
            );
            init?.signal?.addEventListener(
              'abort',
              () => {
                try {
                  controller.close();
                } catch {}
              },
              { once: true },
            );
          },
        });
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    };
    const paths = statePaths(home, join(home, 'workspaces'));
    const options = foregroundRunnerOptions({
      config: testConfig(home),
      paths,
      logger: noopLogger(),
      signal: new AbortController().signal,
      // Stand-in for this host's agy/codex/devin probes; the mapping has its own test.
      probeCapabilities: async () => ({
        antigravity: { installed: true, version: '1.5.27', authenticated: true, source: 'local' },
        codexLogin: { state: 'absent' },
        devin: { installed: false },
      }),
    });

    const runner = await connectOarMachineRunner({
      ...options,
      fetchImpl,
    });
    try {
      await vi.waitFor(() => expect(presenceBodies.length).toBeGreaterThanOrEqual(1), {
        timeout: 5_000,
        interval: 10,
      });
    } finally {
      await runner.dispose();
    }

    const reported = presenceBodies[0]?.capabilities;
    expect(reported).toMatchObject({
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerReleaseVersion: '0.1.1300',
      runnerAutoUpdate: { supported: false, state: 'unsupported', reason: 'blocked' },
      osPlatform: osPlatformOf(process.platform),
      antigravity: { installed: true, version: '1.5.27', authenticated: true, source: 'local' },
      codexLogin: { state: 'absent' },
      devin: { installed: false },
    });
    // The server reads this body as a runner inside the protocol window it dispatches to.
    const parsed = parseReportedCapabilities(reported);
    expect(parsed?.runnerProtocolVersion).toBe(RUNNER_PROTOCOL_VERSION);
    expect(parsed?.arch).toBeDefined();
    expect(runnerOutOfWindow(parsed, MIN_SUPPORTED_RUNNER_PROTOCOL)).toBe(false);
  });

  test('reports runnerAutoUpdate.supported=false even on a managed-looking install', async () => {
    const home = testTempDir('oar-cli-presence-managed-');
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: 'c'.repeat(64), teamId: 'team-1', serverUrl: 'http://server' })}\n`,
    );
    const prevVitest = process.env.VITEST;
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDesktop = process.env.CAIRN_DESKTOP_BUNDLED;
    const prevDocker = process.env.CAIRN_DOCKER;
    const prevReadOnly = process.env.CAIRN_RUNNER_READ_ONLY;
    const prevWritable = process.env.CAIRN_SELF_UPDATE_WRITABLE;
    const prevRelease = process.env.CAIRN_RUNNER_RELEASE_VERSION;
    const prevArgv1 = process.argv[1];
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    delete process.env.CAIRN_DESKTOP_BUNDLED;
    delete process.env.CAIRN_DOCKER;
    delete process.env.CAIRN_RUNNER_READ_ONLY;
    process.env.CAIRN_SELF_UPDATE_WRITABLE = '1';
    process.env.CAIRN_RUNNER_RELEASE_VERSION = '0.1.1300';
    process.argv[1] = join(home, 'self-update', 'versions', '0.1.1300', 'cli.mjs');

    try {
      const presenceBodies: Array<{ capabilities?: Record<string, unknown> }> = [];
      const fetchImpl: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.startsWith('/api/machine/credential/')) {
          return new Response('not implemented', { status: 404 });
        }
        if (url.pathname === '/api/machine/presence') {
          presenceBodies.push(
            JSON.parse(String(init?.body)) as { capabilities?: Record<string, unknown> },
          );
          return Response.json({ ok: true });
        }
        if (url.pathname === '/api/machine/offline') return Response.json({ applied: true });
        if (url.pathname === '/api/machine/stream') {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
              );
              init?.signal?.addEventListener(
                'abort',
                () => {
                  try {
                    controller.close();
                  } catch {}
                },
                { once: true },
              );
            },
          });
          return new Response(body, { headers: { 'content-type': 'text/event-stream' } });
        }
        throw new Error(`unexpected request ${url.pathname}`);
      };
      const paths = statePaths(home, join(home, 'workspaces'));
      const options = foregroundRunnerOptions({
        config: testConfig(home),
        paths,
        logger: noopLogger(),
        signal: new AbortController().signal,
        probeCapabilities: async () => ({}),
      });

      const runner = await connectOarMachineRunner({
        ...options,
        fetchImpl,
      });
      try {
        await vi.waitFor(() => expect(presenceBodies.length).toBeGreaterThanOrEqual(1), {
          timeout: 5_000,
          interval: 10,
        });
      } finally {
        await runner.dispose();
      }

      expect(presenceBodies[0]?.capabilities?.runnerAutoUpdate).toEqual({
        supported: false,
        state: 'unsupported',
        reason: 'blocked',
      });
    } finally {
      if (prevVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = prevVitest;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevDesktop === undefined) delete process.env.CAIRN_DESKTOP_BUNDLED;
      else process.env.CAIRN_DESKTOP_BUNDLED = prevDesktop;
      if (prevDocker === undefined) delete process.env.CAIRN_DOCKER;
      else process.env.CAIRN_DOCKER = prevDocker;
      if (prevReadOnly === undefined) delete process.env.CAIRN_RUNNER_READ_ONLY;
      else process.env.CAIRN_RUNNER_READ_ONLY = prevReadOnly;
      if (prevWritable === undefined) delete process.env.CAIRN_SELF_UPDATE_WRITABLE;
      else process.env.CAIRN_SELF_UPDATE_WRITABLE = prevWritable;
      if (prevRelease === undefined) delete process.env.CAIRN_RUNNER_RELEASE_VERSION;
      else process.env.CAIRN_RUNNER_RELEASE_VERSION = prevRelease;
      if (prevArgv1 !== undefined) process.argv[1] = prevArgv1;
    }
  });
});
