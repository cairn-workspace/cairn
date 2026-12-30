import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { join, resolve } from 'node:path';
import type { Duplex } from 'node:stream';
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
  runnerPlatformKey,
  type StreamAppendRequest,
} from '@cairn/shared';
import { agentBrowserSessionName } from '@cairn/shared/agent-browser-session';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { buildOarWorkerRuntime, buildProgram, foregroundRunnerOptions } from '../src/cli.js';
import { connectOarMachineRunner } from '../src/engine/machine-oar-runner.js';
import type { HostToolDefinition } from '../src/engine/oar/mcp.js';
import { OAR_PRESENCE_PROBE_GRACE_MS } from '../src/engine/oar/presence-capabilities.js';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
} from '../src/engine/oar/worker-adapter.js';
import type { WorkerPersistedState } from '../src/engine/oar/worker-lifecycle.js';
import type { DaemonConfig } from '../src/machine/config.js';
import { CUA_DRIVER_TOOL_SPECS } from '../src/machine/desktop/cua-driver-tool-specs.js';
import type { DaemonLogger } from '../src/machine/log.js';
import { statePaths } from '../src/machine/state.js';
import { readSelfUpdateState } from '../src/updater/index.js';
import { testTempDir } from './test-temp-dir.js';

/** A minimal conforming OAR runtime session that completes immediately on prompt. */
class InstantOarSession implements OarRuntimeSession {
  readonly id: string;
  readonly promptCalls: string[] = [];
  disposed = false;
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;
  private readonly autoComplete: boolean;
  private terminalEmitted = false;

  constructor(id: string, opts: { autoComplete?: boolean } = {}) {
    this.id = id;
    this.autoComplete = opts.autoComplete ?? true;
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
    if (this.autoComplete) this.complete();
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  complete(): void {
    if (this.terminalEmitted) return;
    this.terminalEmitted = true;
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
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const inputId = options?.inputId ?? 'deliver-1';
    const outcome = await this.prompt(input);
    return outcome.kind === 'rejected'
      ? { landed: 'rejected', inputId, code: outcome.code, reason: outcome.reason, result: outcome }
      : { landed: 'prompted', inputId, result: outcome };
  }

  async abort(): Promise<ControlOutcome> {
    const request: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.nextSeq++,
      receivedAt: 1,
      kind: 'request',
      id: 'abort-1',
      direction: 'toRuntime',
      body: { kind: 'abort' },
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
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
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
      serverName: 'cairn-worker',
      tools,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
    });
  });

  test('--managed-by-desktop constructs no updater and presence reports it as the reason', () => {
    const home = testTempDir('oar-cli-managed-');
    const options = foregroundRunnerOptions({
      config: testConfig(home),
      paths: statePaths(home, join(home, 'workspaces')),
      logger: noopLogger(),
      signal: new AbortController().signal,
      probeCapabilities: async () => ({}),
      managedByDesktop: true,
    });
    expect(options.selfUpdate).toBeUndefined();
    expect(options.release.autoUpdate()).toEqual({
      supported: false,
      state: 'unsupported',
      reason: 'managed-by-desktop',
    });
    const start = buildProgram().commands.find((c) => c.name() === 'start');
    expect(start?.options.map((o) => o.long)).toContain('--managed-by-desktop');
  });

  test('foreground runner options hand a live worker adapter and spawnable bridge to connectOarMachineRunner', async () => {
    const home = testTempDir('oar-cli-runner-');
    const paths = statePaths(home, join(home, 'workspaces'));
    const config = testConfig(home);

    const originalArgv1 = process.argv[1];
    process.argv[1] = resolve(import.meta.dirname, '../src/cli.ts');
    onTestFinished(() => {
      if (originalArgv1 === undefined) process.argv.splice(1, 1);
      else process.argv[1] = originalArgv1;
    });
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
    // The standalone MCP bridge script is respawned as the credential-free stdio bridge.
    expect(bridge?.runnerArgs?.at(-1)).toBe('mcp-bridge');
    expect(bridge?.runnerArgs?.[0]).toMatch(/cairn-oar-mcp-bridge\.mjs$/);
    vi.stubEnv('AGENT_BROWSER_BINARY', process.execPath);
    vi.stubEnv('AGENT_BROWSER_EXECUTABLE_PATH', process.execPath);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{"tools":[]}', { status: 200 })),
    );
    onTestFinished(() => {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    });
    const sessionTools = await bridge?.createTools?.(
      {
        sessionId: 'session-cwd-binding',
        runEpoch: 1,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
      },
      {
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
    );
    const sessionToolNames = sessionTools?.map((tool) => tool.name) ?? [];
    expect(sessionToolNames).toEqual(
      expect.arrayContaining([
        'ask_user',
        'request_approval',
        'attach_file',
        'read_attachment',
        'read_mention',
        'get_secret',
        'browser_navigate',
        'browser_snapshot',
        'browser_act',
        'list_helper_options',
        'call_helper',
        'wait_helpers',
        'send_helper',
        'answer_helper',
        'merge_helper',
        'stop_helper',
        'list_helpers',
      ]),
    );
    expect(sessionToolNames).not.toContain('board_read');
    expect(sessionToolNames).not.toContain('board_post');

    const trivialSessionTools = await bridge?.createTools?.(
      {
        sessionId: 'session-cwd-binding-none',
        runEpoch: 1,
        prompt: 'Fix typo',
        cwd: '/tmp/project',
        helperPolicy: 'none',
      },
      {
        runEpoch: () => 1,
        isClosed: () => false,
        onSessionClosed: () => {},
      },
    );
    const trivialToolNames = trivialSessionTools?.map((tool) => tool.name) ?? [];
    expect(trivialToolNames).toEqual(
      expect.arrayContaining([
        'ask_user',
        'request_approval',
        'attach_file',
        'read_attachment',
        'read_mention',
        'get_secret',
        'browser_navigate',
        'browser_snapshot',
        'browser_act',
      ]),
    );
    expect(trivialToolNames).not.toContain('board_read');
    expect(trivialToolNames).not.toContain('board_post');
    expect(trivialToolNames).not.toContain('call_helper');
    expect(trivialToolNames).not.toContain('wait_helpers');
    expect(trivialToolNames).not.toContain('list_helper_options');
  });

  test('foreground runner host tools refuse once the live session is closed', async () => {
    const home = testTempDir('oar-cli-closed-');
    const paths = statePaths(home, join(home, 'workspaces'));
    const options = foregroundRunnerOptions({
      config: testConfig(home),
      paths,
      logger: noopLogger(),
      signal: new AbortController().signal,
      probeCapabilities: async () => ({}),
    });
    const fetchSpy = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchSpy);
    onTestFinished(() => {
      vi.unstubAllGlobals();
    });
    const sessionTools = await options.worker?.adapter?.hostToolsBridge?.createTools?.(
      { sessionId: 'session-closed', runEpoch: 2, prompt: 'Ask the owner', cwd: '/tmp/project' },
      { runEpoch: () => 2, isClosed: () => true, onSessionClosed: () => {} },
    );
    const askUser = sessionTools?.find((tool) => tool.name === 'ask_user');
    expect(askUser).toBeDefined();
    await expect(askUser?.invoke({ question: 'Proceed?' })).rejects.toThrow(
      'this session is closed',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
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
    let liveRunEpoch: (() => number) | undefined;
    const secondWorker = buildOarWorkerRuntime({
      home,
      runnerCommand: '/opt/cairn/cairn-runner',
      runnerArgs: ['mcp-bridge'],
      createTools: (_input, live) => {
        liveRunEpoch = live.runEpoch;
        return [];
      },
    });
    const second = await secondWorker.runSession(
      { ...dispatch, runEpoch: 6 },
      {
        ...secondWorker.adapter,
        createClient: () => client,
        append,
        reportStatus,
      },
    );

    expect(second).toMatchObject({ status: 'completed', runtimeSessionId: 'agy-cold-0' });
    // The first run used the dispatched epoch 5; the server re-dispatched the restart at epoch 6.
    expect(appends[0]?.runEpoch).toBe(5);
    expect(appends.at(-1)?.runEpoch).toBe(6);
    expect(liveRunEpoch?.()).toBe(6);
    const secondState = JSON.parse(readFileSync(statePath, 'utf8')) as WorkerPersistedState;
    expect(secondState).toMatchObject({
      phase: 'disposed',
      runEpoch: 6,
      nativeSessionId: 'agy-cold-0',
    });
    expect(secondState.lastAckedGlobalSeq).toBeGreaterThan(firstState.lastAckedGlobalSeq);
    // The second run directly reopened the persisted native session without a throwaway cold open.
    expect(openedIds).toEqual(['agy-cold-0', 'agy-cold-0']);
  });
});

interface HeldWebSocketConnection {
  readonly path: string;
  readonly socket: Duplex;
}

/** A loopback WebSocket endpoint that completes handshakes and then holds sockets open. */
async function startHeldWebSockets(): Promise<{
  readonly url: string;
  readonly port: number;
  readonly count: (pathPrefix: string) => number;
  readonly closePath: (pathPrefix: string) => void;
  readonly close: () => Promise<void>;
}> {
  const connections: HeldWebSocketConnection[] = [];
  const server = createHttpServer();
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string') {
      socket.destroy();
      return;
    }
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    const offered = String(req.headers['sec-websocket-protocol'] ?? '')
      .split(',')
      .map((protocol) => protocol.trim());
    const headers = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${accept}`,
      ...(offered.includes('binary') ? ['Sec-WebSocket-Protocol: binary'] : []),
    ];
    socket.write(`${headers.join('\r\n')}\r\n\r\n`);
    const connection: HeldWebSocketConnection = { path: req.url ?? '', socket };
    connections.push(connection);
    socket.on('close', () => {
      const index = connections.indexOf(connection);
      if (index >= 0) connections.splice(index, 1);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('websocket holder has no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    port: address.port,
    count: (pathPrefix) => connections.filter((conn) => conn.path.startsWith(pathPrefix)).length,
    closePath: (pathPrefix) => {
      for (const conn of [...connections]) {
        if (conn.path.startsWith(pathPrefix)) conn.socket.destroy();
      }
    },
    close: async () => {
      for (const conn of [...connections]) conn.socket.destroy();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  };
}

function sseFrame(event: unknown): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

describe('foreground runner machine tools', () => {
  test('machine.tool events post outcomes with the active connectionId, and a control screen makes the next call owner-controlled', async () => {
    const heldWebSockets = await startHeldWebSockets();
    const home = testTempDir('oar-cli-machine-tool-');
    const browserSocketDir = testTempDir('oar-cli-machine-tool-sockets-');
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: 'c'.repeat(64), teamId: 'team-1', serverUrl: heldWebSockets.url })}\n`,
    );
    const previousSocketDir = process.env.AGENT_BROWSER_SOCKET_DIR;
    process.env.AGENT_BROWSER_SOCKET_DIR = browserSocketDir;

    const presenceBodies: Array<{ capabilities?: { machineTools?: unknown } }> = [];
    const toolPosts: Array<{ path: string; body: unknown }> = [];
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.pathname === '/api/machine/presence') {
        presenceBodies.push(JSON.parse(String(init?.body)) as (typeof presenceBodies)[number]);
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/offline') return Response.json({ applied: true });
      if (url.pathname.startsWith('/api/machine/tool/')) {
        toolPosts.push({ path: url.pathname, body: JSON.parse(String(init?.body)) });
        return Response.json({ ok: true });
      }
      if (url.pathname === '/api/machine/stream') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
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

    let ownerProbe: () => boolean = () => false;
    const machineToolCalls: unknown[] = [];
    const machineTools = {
      list: () => [
        {
          name: 'browser_navigate',
          description: 'Open a URL.',
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
          ready: true,
        },
      ],
      call: async (name: string, args: Record<string, unknown>) => {
        machineToolCalls.push({ name, args });
        if (ownerProbe()) {
          return {
            ok: false as const,
            reason: 'owner_holds_control' as const,
            message: 'the owner is controlling this browser',
          };
        }
        return { ok: true as const, text: `ran ${name}` };
      },
      hostTools: () => [],
      setOwnerControlProbe: (probe: () => boolean) => {
        ownerProbe = probe;
      },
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
      machineTools: machineTools as never,
    });

    const send = (event: unknown) => {
      streamController?.enqueue(encoder.encode(sseFrame(event)));
    };
    const firstRequestId = '11111111-1111-4111-8111-111111111111';
    const secondRequestId = '22222222-2222-4222-8222-222222222222';
    try {
      await vi.waitFor(() => expect(streamController).toBeDefined(), {
        timeout: 5_000,
        interval: 10,
      });
      await vi.waitFor(() => expect(presenceBodies.length).toBeGreaterThanOrEqual(1), {
        timeout: 5_000,
        interval: 10,
      });
      expect(presenceBodies[0]?.capabilities?.machineTools).toEqual(machineTools.list());

      send({
        type: 'machine.tool',
        requestId: firstRequestId,
        tool: 'browser_navigate',
        args: { url: 'https://example.com' },
        scopeKey: 'browser:chief-u-team',
      });
      await vi.waitFor(() => expect(toolPosts).toHaveLength(1), { timeout: 5_000, interval: 10 });
      expect(toolPosts[0]).toEqual({
        path: `/api/machine/tool/${firstRequestId}`,
        body: {
          connectionId: 'connection-1',
          result: { ok: true, text: 'ran browser_navigate' },
        },
      });

      const scopeKey = 'browser:scope-control';
      writeFileSync(
        join(browserSocketDir, `${agentBrowserSessionName('chief:scope-control')}.stream`),
        `${heldWebSockets.port}\n`,
      );
      const screenId = 'b'.repeat(64);
      send({
        type: 'computer.screen',
        channel: {
          id: screenId,
          computerId: 'computer-1',
          scopeKey,
          generation: 1,
          kind: 'control',
          surface: 'browser',
          expiresAt: Date.now() + 60_000,
          controlLeaseId: 'lease-1',
          controlFence: 1,
        },
      });
      await vi.waitFor(() => expect(heldWebSockets.count('/?pacing=')).toBe(1), {
        timeout: 5_000,
        interval: 10,
      });
      await vi.waitFor(
        () => expect(heldWebSockets.count(`/api/machine/computer-screen/${screenId}`)).toBe(1),
        { timeout: 5_000, interval: 10 },
      );

      send({
        type: 'machine.tool',
        requestId: secondRequestId,
        tool: 'browser_navigate',
        args: { url: 'https://example.com/controlled' },
        scopeKey,
      });
      await vi.waitFor(() => expect(toolPosts).toHaveLength(2), { timeout: 5_000, interval: 10 });
      expect(toolPosts[1]).toEqual({
        path: `/api/machine/tool/${secondRequestId}`,
        body: {
          connectionId: 'connection-1',
          result: {
            ok: false,
            reason: 'owner_holds_control',
            message: 'the owner is controlling this browser',
          },
        },
      });
      expect(machineToolCalls).toHaveLength(2);

      heldWebSockets.closePath(`/api/machine/computer-screen/${screenId}`);
      await vi.waitFor(
        () => expect(heldWebSockets.count(`/api/machine/computer-screen/${screenId}`)).toBe(0),
        { timeout: 5_000, interval: 10 },
      );
    } finally {
      await runner.dispose();
      if (previousSocketDir === undefined) delete process.env.AGENT_BROWSER_SOCKET_DIR;
      else process.env.AGENT_BROWSER_SOCKET_DIR = previousSocketDir;
      await heldWebSockets.close();
    }
  }, 20_000);
});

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

    const reported = presenceBodies[0]?.capabilities as Record<string, unknown> | undefined;
    expect(reported).toMatchObject({
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerReleaseVersion: '0.1.1300',
      runnerAutoUpdate: { supported: false, state: 'unsupported', reason: 'development' },
    });
    expect(reported).not.toHaveProperty('agentBrowserStream');
    expect(
      (reported?.machineTools as Array<{ name: string }> | undefined)?.map((tool) => tool.name),
    ).toEqual([
      'browser_navigate',
      'browser_snapshot',
      'browser_act',
      ...CUA_DRIVER_TOOL_SPECS.map((tool) => tool.name),
    ]);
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

    const reported = presenceBodies[0]?.capabilities as Record<string, unknown> | undefined;
    expect(reported).toMatchObject({
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      runnerReleaseVersion: '0.1.1300',
      runnerAutoUpdate: { supported: false, state: 'unsupported', reason: 'desktop-bundled' },
      osPlatform: osPlatformOf(process.platform),
      antigravity: { installed: true, version: '1.5.27', authenticated: true, source: 'local' },
      codexLogin: { state: 'absent' },
      devin: { installed: false },
    });
    expect(reported).not.toHaveProperty('agentBrowserStream');
    expect(
      (reported?.machineTools as Array<{ name: string }> | undefined)?.map((tool) => tool.name),
    ).toEqual([
      'browser_navigate',
      'browser_snapshot',
      'browser_act',
      ...CUA_DRIVER_TOOL_SPECS.map((tool) => tool.name),
    ]);
    // The server reads this body as a runner inside the protocol window it dispatches to.
    const parsed = parseReportedCapabilities(reported);
    expect(parsed?.runnerProtocolVersion).toBe(RUNNER_PROTOCOL_VERSION);
    expect(parsed?.arch).toBeDefined();
    expect(runnerOutOfWindow(parsed, MIN_SUPPORTED_RUNNER_PROTOCOL)).toBe(false);
  });

  test('reports runnerAutoUpdate.supported=true on a managed-looking install', async () => {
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
        supported: true,
        state: 'idle',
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

function createTarGz(sourceDir: string, outPath: string): { sha256: string; size: number } {
  execFileSync('tar', ['-C', sourceDir, '-czf', outPath, '.']);
  const bytes = readFileSync(outPath);
  return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength };
}

function fakeSessionRecord(input: {
  sessionId: string;
  status: string;
  runtimeSessionId?: string | null;
  nextGlobalSeq?: number;
}) {
  return {
    session: {
      id: input.sessionId,
      teamId: 'team-1',
      kind: 'worker',
      runtime: 'antigravity',
      runtimeSessionId: input.runtimeSessionId ?? null,
      machineId: 'machine-1',
      status: input.status,
      runEpoch: 1,
      nextGlobalSeq: Math.max(1, input.nextGlobalSeq ?? 1),
      epochCursors: {},
      checkpointEveryRecords: 100,
      disposeAfterIdleMs: null,
      createdAt: 1,
      updatedAt: 1,
      closedAt: null,
    },
  };
}

describe('foreground runner self-update drain wiring', () => {
  function writeMachine(home: string, serverUrl = 'http://server'): void {
    writeFileSync(
      join(home, 'machine.json'),
      `${JSON.stringify({ machineId: 'machine-1', token: 'c'.repeat(64), teamId: 'team-1', serverUrl })}\n`,
    );
  }

  function makeArchive(home: string): { archive: string; meta: { sha256: string; size: number } } {
    const pkgSrc = testTempDir('oar-cli-self-update-pkg-');
    mkdirSync(join(pkgSrc, 'dist'), { recursive: true });
    writeFileSync(
      join(pkgSrc, 'dist', 'cli.mjs'),
      'if (process.argv.includes("--version")) { console.log("0.3.0"); process.exit(0); }\n',
    );
    const archive = join(home, 'runner.tar.gz');
    return { archive, meta: createTarGz(pkgSrc, archive) };
  }

  function useManagedInstallEnv(home: string): () => void {
    const previous = {
      vitest: process.env.VITEST,
      nodeEnv: process.env.NODE_ENV,
      desktop: process.env.CAIRN_DESKTOP_BUNDLED,
      docker: process.env.CAIRN_DOCKER,
      readOnly: process.env.CAIRN_RUNNER_READ_ONLY,
      writable: process.env.CAIRN_SELF_UPDATE_WRITABLE,
      release: process.env.CAIRN_RUNNER_RELEASE_VERSION,
      feed: process.env.CAIRN_UPDATE_FEED_URL,
      argv1: process.argv[1],
    };
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    delete process.env.CAIRN_DESKTOP_BUNDLED;
    delete process.env.CAIRN_DOCKER;
    delete process.env.CAIRN_RUNNER_READ_ONLY;
    process.env.CAIRN_SELF_UPDATE_WRITABLE = '1';
    process.env.CAIRN_RUNNER_RELEASE_VERSION = '0.2.3';
    process.env.CAIRN_UPDATE_FEED_URL = 'http://feed';
    process.argv[1] = join(home, 'self-update', 'versions', '0.2.3', 'dist', 'cli.mjs');
    return () => {
      if (previous.vitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = previous.vitest;
      if (previous.nodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = previous.nodeEnv;
      if (previous.desktop === undefined) delete process.env.CAIRN_DESKTOP_BUNDLED;
      else process.env.CAIRN_DESKTOP_BUNDLED = previous.desktop;
      if (previous.docker === undefined) delete process.env.CAIRN_DOCKER;
      else process.env.CAIRN_DOCKER = previous.docker;
      if (previous.readOnly === undefined) delete process.env.CAIRN_RUNNER_READ_ONLY;
      else process.env.CAIRN_RUNNER_READ_ONLY = previous.readOnly;
      if (previous.writable === undefined) delete process.env.CAIRN_SELF_UPDATE_WRITABLE;
      else process.env.CAIRN_SELF_UPDATE_WRITABLE = previous.writable;
      if (previous.release === undefined) delete process.env.CAIRN_RUNNER_RELEASE_VERSION;
      else process.env.CAIRN_RUNNER_RELEASE_VERSION = previous.release;
      if (previous.feed === undefined) delete process.env.CAIRN_UPDATE_FEED_URL;
      else process.env.CAIRN_UPDATE_FEED_URL = previous.feed;
      if (previous.argv1 !== undefined) process.argv[1] = previous.argv1;
    };
  }

  function workerEvent(id: string, clientMessageId: string) {
    return {
      type: 'oar.worker',
      sessionId: id,
      runtime: 'antigravity',
      prompt: `work on ${id}`,
      cwd: '/tmp/project',
      runEpoch: 1,
      clientMessageId,
    };
  }

  function manualSessionClient(sessions: InstantOarSession[]): OarRuntimeClient {
    return {
      probeInstallation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/opt/agy',
        version: '1.5.25',
      }),
      openSession: async () => {
        const session = new InstantOarSession(`native-self-update-${sessions.length + 1}`, {
          autoComplete: false,
        });
        sessions.push(session);
        return session;
      },
    };
  }

  function selfUpdateFeedFetch(input: {
    archive: string;
    meta: { sha256: string; size: number };
    presence: (body: unknown) => Promise<Response> | Response;
    stream: (signal?: AbortSignal) => Response;
    reclaimable?: () => Promise<Response> | Response;
    offline?: () => Promise<Response> | Response;
    onStatus?: (status: { sessionId: string; status: string }) => void;
  }): typeof fetch {
    let globalSeq = 0;
    return (async (rawInput, init) => {
      const url = new URL(String(rawInput));
      if (url.hostname === 'feed') {
        const key = runnerPlatformKey(process.platform, process.arch);
        if (url.pathname.endsWith('/runner-latest.json')) {
          return Response.json({
            version: '0.3.0',
            files: {
              [key]: {
                name: 'cairn-runner-0.3.0.tar.gz',
                size: input.meta.size,
                sha256: input.meta.sha256,
              },
            },
          });
        }
        if (url.pathname.endsWith('/cairn-runner-0.3.0.tar.gz')) {
          return new Response(readFileSync(input.archive), { status: 200 });
        }
        return new Response('not found', { status: 404 });
      }
      if (url.pathname.startsWith('/api/machine/credential/')) {
        return new Response('not implemented', { status: 404 });
      }
      if (url.pathname === '/api/machine/presence') {
        return input.presence(JSON.parse(String(init?.body)));
      }
      if (url.pathname === '/api/machine/offline') {
        return input.offline?.() ?? Response.json({ applied: true });
      }
      if (url.pathname === '/api/machine/stream') return input.stream(init?.signal ?? undefined);
      if (/^\/api\/machines\/machine-1\/workspaces\/reclaimable/.test(url.pathname)) {
        return input.reclaimable?.() ?? Response.json({ conversationIds: [] });
      }
      const appendMatch = /^\/api\/machine\/oar\/sessions\/([^/]+)\/append$/.exec(url.pathname);
      if (appendMatch !== null) {
        const body = JSON.parse(String(init?.body)) as {
          sessionId: string;
          runEpoch: number;
          records: unknown[];
        };
        globalSeq += body.records.length;
        return Response.json({
          sessionId: body.sessionId,
          runEpoch: body.runEpoch,
          accepted: body.records.length,
          duplicates: 0,
          lastGlobalSeq: globalSeq,
        });
      }
      const statusMatch = /^\/api\/machine\/oar\/sessions\/([^/]+)\/status$/.exec(url.pathname);
      if (statusMatch !== null) {
        const body = JSON.parse(String(init?.body)) as {
          sessionId: string;
          status: string;
          runtimeSessionId?: string;
        };
        input.onStatus?.({ sessionId: body.sessionId, status: body.status });
        return Response.json(
          fakeSessionRecord({
            sessionId: body.sessionId,
            status: body.status,
            runtimeSessionId: body.runtimeSessionId ?? null,
            nextGlobalSeq: globalSeq + 1,
          }),
        );
      }
      throw new Error(`unexpected request ${url}`);
    }) as typeof fetch;
  }

  async function disposeAndFinishSessions(
    runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined,
    sessions: InstantOarSession[],
  ): Promise<void> {
    if (runner === undefined) return;
    const disposing = runner.dispose();
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const session of sessions) session.complete();
    await disposing;
  }

  test('a busy runner converges: a worker pushed while draining is held, so the swap follows the in-flight session', async () => {
    const home = testTempDir('oar-cli-self-update-drain-');
    writeMachine(home);
    const { archive, meta } = makeArchive(home);
    const restoreEnv = useManagedInstallEnv(home);
    const firstSessionId = 'session-self-update-drain';
    const secondSessionId = 'session-pushed-during-drain';
    const sessions: InstantOarSession[] = [];
    const statuses: Array<{ sessionId: string; status: string }> = [];
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const encoder = new TextEncoder();
    const sendStreamEvent = (event: unknown) => {
      streamController?.enqueue(encoder.encode(sseFrame(event)));
    };
    const fetchImpl = selfUpdateFeedFetch({
      archive,
      meta,
      presence: () => Response.json({ ok: true, update: { targetVersion: '0.3.0' } }),
      onStatus: (status) => statuses.push(status),
      stream: (signal) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
            );
            controller.enqueue(encoder.encode(sseFrame(workerEvent(firstSessionId, 'client-1'))));
            signal?.addEventListener(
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
      },
    });

    let runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined;
    try {
      const paths = statePaths(home, join(home, 'workspaces'));
      const options = foregroundRunnerOptions({
        config: testConfig(home),
        paths,
        logger: noopLogger(),
        signal: new AbortController().signal,
        probeCapabilities: async () => ({}),
        fetchImpl,
      });
      const client = manualSessionClient(sessions);
      runner = await connectOarMachineRunner({
        ...options,
        fetchImpl,
        worker: {
          ...options.worker,
          adapter: { ...options.worker?.adapter, createClient: () => client },
        },
      });

      await vi.waitFor(() => expect(sessions[0]?.promptCalls.length).toBe(1), {
        timeout: 5_000,
        interval: 10,
      });
      await vi.waitFor(() => expect(options.release.autoUpdate().state).toBe('waiting-idle'), {
        timeout: 5_000,
        interval: 10,
      });

      sendStreamEvent(workerEvent(secondSessionId, 'client-2'));
      await vi.waitFor(
        () =>
          expect(runner?.stream.dispatcher.heldSessions()).toContainEqual({
            sessionId: secondSessionId,
            runEpoch: 1,
            phase: 'opening',
          }),
        { timeout: 5_000, interval: 10 },
      );
      expect(sessions).toHaveLength(1);
      expect(runner.stream.dispatcher.inFlightCount).toBe(1);

      sessions[0]?.complete();
      await vi.waitFor(() => expect(readSelfUpdateState(home).pending).toBe('0.3.0'), {
        timeout: 5_000,
        interval: 10,
      });
      await vi.waitFor(() => expect(runner?.selfUpdateExitCode).toBe(75), {
        timeout: 5_000,
        interval: 10,
      });
      await runner.done;

      for (const [sessionId, nativeSessionId] of [
        [firstSessionId, 'native-self-update-1'],
      ] as const) {
        const snapshotPath = join(
          home,
          'oar',
          'lifecycle',
          `worker-${encodeURIComponent(sessionId)}.json`,
        );
        expect(existsSync(snapshotPath)).toBe(true);
        expect(
          JSON.parse(readFileSync(snapshotPath, 'utf8')) as WorkerPersistedState,
        ).toMatchObject({
          sessionId,
          nativeSessionId,
          runEpoch: 1,
          phase: 'disposed',
          cleanupPending: false,
        });
      }
      expect(statuses).toEqual(
        expect.arrayContaining([
          { sessionId: firstSessionId, status: 'active' },
          { sessionId: firstSessionId, status: 'completed' },
        ]),
      );
      expect(sessions).toHaveLength(1);
      expect(statuses.some((status) => status.sessionId === secondSessionId)).toBe(false);
    } finally {
      await disposeAndFinishSessions(runner, sessions);
      restoreEnv();
    }
  }, 20_000);

  test('screen relays and browser actions keep a draining runner non-idle until both close', async () => {
    const home = testTempDir('oar-cli-update-live-io-');
    const heldWebSockets = await startHeldWebSockets();
    writeMachine(home, heldWebSockets.url);
    const { archive, meta } = makeArchive(home);
    const restoreEnv = useManagedInstallEnv(home);
    const previousSocketDir = process.env.AGENT_BROWSER_SOCKET_DIR;
    const previousBrowserBinary = process.env.AGENT_BROWSER_BINARY;
    const browserSocketDir = testTempDir('oar-cli-browser-sockets-');
    const scopeKey = 'browser:scope-self-update-relay';
    writeFileSync(
      join(browserSocketDir, `${agentBrowserSessionName('chief:scope-self-update-relay')}.stream`),
      `${heldWebSockets.port}\n`,
    );
    process.env.AGENT_BROWSER_SOCKET_DIR = browserSocketDir;

    const browserReadyFile = join(home, 'browser-action-ready');
    const browserReleaseFile = join(home, 'browser-action-release');
    const fakeBrowserBinary = join(home, 'fake-agent-browser');
    writeFileSync(
      fakeBrowserBinary,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(browserReadyFile)}, 'ready');
setInterval(() => {
  if (fs.existsSync(${JSON.stringify(browserReleaseFile)})) process.exit(0);
}, 10);
`,
    );
    chmodSync(fakeBrowserBinary, 0o700);
    process.env.AGENT_BROWSER_BINARY = fakeBrowserBinary;

    const screenId = 'a'.repeat(64);
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const fetchImpl = selfUpdateFeedFetch({
      archive,
      meta,
      presence: () => Response.json({ ok: true, update: { targetVersion: '0.3.0' } }),
      stream: (signal) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
            );
            controller.enqueue(
              encoder.encode(
                sseFrame({
                  type: 'computer.screen',
                  channel: {
                    id: screenId,
                    computerId: 'computer-1',
                    scopeKey,
                    generation: 1,
                    kind: 'view',
                    surface: 'browser',
                    expiresAt: Date.now() + 60_000,
                    controlLeaseId: null,
                    controlFence: 0,
                  },
                }),
              ),
            );
            signal?.addEventListener(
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
      },
    });

    let runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined;
    try {
      const paths = statePaths(home, join(home, 'workspaces'));
      const options = foregroundRunnerOptions({
        config: testConfig(home),
        paths,
        logger: noopLogger(),
        signal: new AbortController().signal,
        probeCapabilities: async () => ({}),
        fetchImpl,
      });
      runner = await connectOarMachineRunner({
        ...options,
        fetchImpl,
        worker: {
          ...options.worker,
          adapter: { ...options.worker?.adapter, createClient: () => manualSessionClient([]) },
        },
      });

      await vi.waitFor(
        () => {
          expect(heldWebSockets.count('/?pacing=')).toBe(1);
          expect(heldWebSockets.count(`/api/machine/computer-screen/${screenId}`)).toBe(1);
        },
        { timeout: 5_000, interval: 10 },
      );
      await vi.waitFor(() => expect(options.release.autoUpdate().state).toBe('waiting-idle'), {
        timeout: 5_000,
        interval: 10,
      });

      await options.selfUpdate!.updater.tickDrain();
      expect(runner.selfUpdateExitCode).toBeNull();
      expect(readSelfUpdateState(home).pending).toBeNull();

      streamController?.enqueue(
        encoder.encode(
          sseFrame({
            type: 'browser.action',
            requestId: '0c6f1d28-0000-4000-8000-000000000001',
            scopeKey,
            action: { action: 'reload' },
          }),
        ),
      );
      await vi.waitFor(() => expect(existsSync(browserReadyFile)).toBe(true), {
        timeout: 5_000,
        interval: 10,
      });
      heldWebSockets.closePath(`/api/machine/computer-screen/${screenId}`);
      await vi.waitFor(
        () => expect(heldWebSockets.count(`/api/machine/computer-screen/${screenId}`)).toBe(0),
        { timeout: 5_000, interval: 10 },
      );
      await options.selfUpdate!.updater.tickDrain();
      expect(runner.selfUpdateExitCode).toBeNull();
      expect(readSelfUpdateState(home).pending).toBeNull();

      writeFileSync(browserReleaseFile, 'release');
      await vi.waitFor(() => expect(runner?.selfUpdateExitCode).toBe(75), {
        timeout: 5_000,
        interval: 10,
      });
      expect(readSelfUpdateState(home).pending).toBe('0.3.0');
    } finally {
      writeFileSync(browserReleaseFile, 'release');
      if (runner !== undefined) await runner.dispose();
      if (previousSocketDir === undefined) delete process.env.AGENT_BROWSER_SOCKET_DIR;
      else process.env.AGENT_BROWSER_SOCKET_DIR = previousSocketDir;
      if (previousBrowserBinary === undefined) delete process.env.AGENT_BROWSER_BINARY;
      else process.env.AGENT_BROWSER_BINARY = previousBrowserBinary;
      await heldWebSockets.close();
      restoreEnv();
    }
  }, 20_000);

  test('dispose during waiting-idle does not start additional worker sessions', async () => {
    const home = testTempDir('oar-cli-update-shutdown-');
    writeMachine(home);
    const { archive, meta } = makeArchive(home);
    const restoreEnv = useManagedInstallEnv(home);
    const sessions: InstantOarSession[] = [];
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let notifyOfflineRequested: (() => void) | undefined;
    let releaseOffline: ((response: Response) => void) | undefined;
    const offlineRequested = new Promise<void>((resolve) => {
      notifyOfflineRequested = resolve;
    });
    const offlineResponse = new Promise<Response>((resolve) => {
      releaseOffline = resolve;
    });
    let notifySecondSessionOpened: (() => void) | undefined;
    const secondSessionOpened = new Promise<void>((resolve) => {
      notifySecondSessionOpened = resolve;
    });
    const encoder = new TextEncoder();
    const enqueueEvent = (event: unknown) => {
      streamController?.enqueue(encoder.encode(sseFrame(event)));
    };
    const fetchImpl = selfUpdateFeedFetch({
      archive,
      meta,
      presence: () => Response.json({ ok: true, update: { targetVersion: '0.3.0' } }),
      offline: () => {
        notifyOfflineRequested?.();
        return offlineResponse;
      },
      stream: (signal) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
            );
            controller.enqueue(
              encoder.encode(
                sseFrame(workerEvent('session-before-dispose', 'client-before-dispose')),
              ),
            );
            signal?.addEventListener(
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
      },
    });

    let runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined;
    try {
      const paths = statePaths(home, join(home, 'workspaces'));
      const options = foregroundRunnerOptions({
        config: testConfig(home),
        paths,
        logger: noopLogger(),
        signal: new AbortController().signal,
        probeCapabilities: async () => ({}),
        fetchImpl,
      });
      const baseClient = manualSessionClient(sessions);
      const client: OarRuntimeClient = {
        ...baseClient,
        openSession: async (...args: Parameters<OarRuntimeClient['openSession']>) => {
          const session = await baseClient.openSession(...args);
          if (sessions.length === 2) notifySecondSessionOpened?.();
          return session;
        },
      };
      runner = await connectOarMachineRunner({
        ...options,
        fetchImpl,
        worker: {
          ...options.worker,
          adapter: { ...options.worker?.adapter, createClient: () => client },
        },
      });
      await vi.waitFor(() => expect(options.release.autoUpdate().state).toBe('waiting-idle'), {
        timeout: 5_000,
        interval: 10,
      });
      await vi.waitFor(() => expect(sessions).toHaveLength(1), {
        timeout: 5_000,
        interval: 10,
      });

      const disposing = runner.dispose();
      await offlineRequested;
      enqueueEvent(workerEvent('session-after-dispose', 'client-after-dispose'));
      releaseOffline?.(Response.json({ applied: true }));
      sessions[0]?.complete();

      const outcome = await Promise.race([
        secondSessionOpened.then(() => 'opened' as const),
        disposing.then(() => 'disposed' as const),
      ]);
      expect(outcome).toBe('disposed');
      expect(sessions).toHaveLength(1);
    } finally {
      releaseOffline?.(Response.json({ applied: true }));
      await disposeAndFinishSessions(runner, sessions);
      restoreEnv();
    }
  }, 20_000);

  test('a session blocked inside the disk guard keeps the runner non-idle', async () => {
    const home = testTempDir('oar-cli-update-diskguard-');
    writeMachine(home);
    const { archive, meta } = makeArchive(home);
    const restoreEnv = useManagedInstallEnv(home);
    const sessions: InstantOarSession[] = [];
    const encoder = new TextEncoder();
    let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let freeMb = 100_000;
    let pushedBlockedSession = false;
    let releaseReclaim: (() => void) | undefined;
    let reclaimRequests = 0;
    const reclaimRequested = new Promise<void>((resolve) => {
      releaseReclaim = resolve;
    });
    const workspaceId = '12345678-1234-1234-1234-123456789abc';
    mkdirSync(join(home, 'workspaces', workspaceId, '.git'), { recursive: true });
    const fetchImpl = selfUpdateFeedFetch({
      archive,
      meta,
      presence: () => {
        if (!pushedBlockedSession) {
          pushedBlockedSession = true;
          setTimeout(() => {
            freeMb = 0;
            streamController?.enqueue(
              encoder.encode(
                sseFrame(workerEvent('session-blocked-in-diskguard', 'client-diskguard')),
              ),
            );
          }, 0);
        }
        return Response.json({ ok: true, update: { targetVersion: '0.3.0' } });
      },
      reclaimable: async () => {
        reclaimRequests += 1;
        await reclaimRequested;
        return Response.json({ conversationIds: [] });
      },
      stream: (signal) => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            streamController = controller;
            controller.enqueue(
              encoder.encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
            );
            signal?.addEventListener(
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
      },
    });

    let runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined;
    try {
      const paths = statePaths(home, join(home, 'workspaces'));
      const options = foregroundRunnerOptions({
        config: testConfig(home),
        paths,
        logger: noopLogger(),
        signal: new AbortController().signal,
        probeCapabilities: async () => ({}),
        fetchImpl,
      });
      const client = manualSessionClient(sessions);
      runner = await connectOarMachineRunner({
        ...options,
        fetchImpl,
        measureDisk: () => ({ freeMb }),
        diskFloorMb: 10,
        worker: {
          ...options.worker,
          adapter: { ...options.worker?.adapter, createClient: () => client },
        },
      });
      await vi.waitFor(() => expect(runner?.stream.dispatcher.inFlightCount).toBe(1), {
        timeout: 5_000,
        interval: 5,
      });
      await vi.waitFor(() => expect(options.release.autoUpdate().state).toBe('waiting-idle'), {
        timeout: 5_000,
        interval: 10,
      });
      await options.selfUpdate!.updater.tickDrain();
      expect(runner.selfUpdateExitCode).toBeNull();
      expect(readSelfUpdateState(home).pending).toBeNull();
      expect(reclaimRequests).toBeGreaterThanOrEqual(1);

      freeMb = 100_000;
      releaseReclaim?.();
      await vi.waitFor(() => expect(sessions[0]?.promptCalls.length).toBe(1), {
        timeout: 5_000,
        interval: 10,
      });
      sessions[0]?.complete();
      await vi.waitFor(() => expect(runner?.selfUpdateExitCode).toBe(75), {
        timeout: 5_000,
        interval: 10,
      });
    } finally {
      releaseReclaim?.();
      await disposeAndFinishSessions(runner, sessions);
      restoreEnv();
    }
  }, 20_000);

  test('waiting-idle is coalesced into a presence sent while another presence is in flight', async () => {
    const home = testTempDir('oar-cli-update-presence-coalesce-');
    writeMachine(home);
    const { archive, meta } = makeArchive(home);
    const restoreEnv = useManagedInstallEnv(home);
    const encoder = new TextEncoder();
    const presenceBodies: Array<{
      capabilities?: { runnerAutoUpdate?: { state?: string } };
    }> = [];
    const pendingPresence: Array<(response: Response) => void> = [];
    let archiveResolve: ((response: Response) => void) | undefined;
    let archiveRequested!: () => void;
    const archiveRequest = new Promise<void>((resolve) => {
      archiveRequested = resolve;
    });
    let streamCount = 0;
    const fetchImpl = selfUpdateFeedFetch({
      archive,
      meta,
      presence: (body) => {
        presenceBodies.push(body as (typeof presenceBodies)[number]);
        if (presenceBodies.length === 1) {
          return Response.json({ ok: true, update: { targetVersion: '0.3.0' } });
        }
        return new Promise<Response>((resolve) => pendingPresence.push(resolve));
      },
      stream: (signal) => {
        streamCount += 1;
        if (streamCount === 1) {
          return new Response(
            encoder.encode(sseFrame({ type: 'hello', connectionId: 'connection-1' })),
            {
              headers: { 'content-type': 'text/event-stream' },
            },
          );
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              encoder.encode(
                sseFrame({ type: 'hello', connectionId: `connection-${streamCount}` }),
              ),
            );
            signal?.addEventListener(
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
      },
    });
    const baseFetchImpl = fetchImpl;
    const controlledFetchImpl: typeof fetch = (async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === 'feed' && url.pathname.endsWith('/cairn-runner-0.3.0.tar.gz')) {
        archiveRequested();
        return new Promise<Response>((resolve) => {
          archiveResolve = resolve;
        });
      }
      return baseFetchImpl(input, init);
    }) as typeof fetch;

    let runner: Awaited<ReturnType<typeof connectOarMachineRunner>> | undefined;
    try {
      const paths = statePaths(home, join(home, 'workspaces'));
      const options = foregroundRunnerOptions({
        config: testConfig(home),
        paths,
        logger: noopLogger(),
        signal: new AbortController().signal,
        probeCapabilities: async () => ({}),
        fetchImpl: controlledFetchImpl,
      });
      runner = await connectOarMachineRunner({
        ...options,
        fetchImpl: controlledFetchImpl,
        worker: {
          ...options.worker,
          initialBackoffMs: 1,
          maxBackoffMs: 1,
        },
      });

      await vi.waitFor(() => expect(presenceBodies.length).toBe(2), {
        timeout: 5_000,
        interval: 5,
      });
      await archiveRequest;
      archiveResolve?.(new Response(readFileSync(archive), { status: 200 }));
      await vi.waitFor(() => expect(options.release.autoUpdate().state).toBe('waiting-idle'), {
        timeout: 5_000,
        interval: 5,
      });
      for (const resolve of pendingPresence.splice(0)) {
        resolve(Response.json({ ok: true, update: { targetVersion: '0.3.0' } }));
      }
      await vi.waitFor(() => expect(presenceBodies.length).toBeGreaterThanOrEqual(3), {
        timeout: 700,
        interval: 5,
      });
      expect(presenceBodies[2]?.capabilities?.runnerAutoUpdate?.state).toBe('waiting-idle');
    } finally {
      for (const resolve of pendingPresence.splice(0)) resolve(Response.json({ ok: true }));
      if (runner !== undefined) await runner.dispose();
      restoreEnv();
    }
  }, 20_000);

  test('hostToolsRunnerCommand spawns mcp-bridge from an external scratch cwd when cliPath is a relative .ts entry', () => {
    const home = testTempDir('oar-cli-rel-ts-');
    const outsideCwd = testTempDir('oar-cli-outside-cwd-');
    const daemonRoot = join(import.meta.dirname, '..');
    const prevCwd = process.cwd();
    const prevArgv1 = process.argv[1];
    let bridge: { runnerCommand: string; runnerArgs?: readonly string[] } | undefined;
    try {
      process.chdir(daemonRoot);
      process.argv[1] = 'src/cli.ts';
      const options = foregroundRunnerOptions({
        config: testConfig(home),
        paths: statePaths(home, join(home, 'workspaces')),
        logger: noopLogger(),
        signal: new AbortController().signal,
        probeCapabilities: async () => ({}),
      });
      bridge = options.worker?.adapter?.hostToolsBridge;
    } finally {
      if (prevArgv1 !== undefined) process.argv[1] = prevArgv1;
      process.chdir(prevCwd);
    }
    expect(bridge).toBeDefined();
    const out = execFileSync(bridge!.runnerCommand, [...(bridge!.runnerArgs ?? []), '--help'], {
      cwd: outsideCwd,
      encoding: 'utf8',
    });
    expect(out).toContain('mcp-bridge');
  });
});
