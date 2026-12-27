import { mkdirSync, writeFileSync } from 'node:fs';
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
import type { StreamAppendRequest } from '@cairn/shared';
import { beforeEach, describe, expect, test } from 'vitest';
import { commitEnv, runGit } from '../src/git.js';
import { connectOarMachineRunner } from '../src/machine-oar-runner.js';
import { createMachineToolService } from '../src/machine-tools/service.js';
import type {
  OarRuntimeClient,
  OarRuntimeSession,
  OarWorkerLifecycleAdapterOptions,
} from '../src/runtime/oar/worker-adapter.js';
import { saveMachineJson, statePaths } from '../src/state.js';
import { fakeLogger } from './fake-logger.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'it-agent', email: 'it@cairn.local' };
const DEV_AUTO_UPDATE = { supported: false, state: 'unsupported', reason: 'development' } as const;

class FakeCompletingSession implements OarRuntimeSession {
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
    const response: ResponseRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.nextSeq++,
      receivedAt: 1,
      kind: 'response',
      requestId: request.id,
      body: { kind: 'accepted' },
    };
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

let tmpRoot: string;
let home: string;
let workspacesRoot: string;
let localRepoDir: string;
let logger: ReturnType<typeof fakeLogger>;

function availableClient(session: OarRuntimeSession): OarRuntimeClient {
  return {
    probeInstallation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/opt/agy',
      version: '1.5.25',
    }),
    openSession: async () => session,
  };
}

async function runRealSessionThroughRunner(opts: {
  sessionId: string;
  runEpoch?: number;
  preexistingRecords?: number;
  client: OarRuntimeClient;
  lifecycle?: OarWorkerLifecycleAdapterOptions;
}): Promise<{
  statusBodies: Array<Record<string, unknown>>;
  appendBodies: StreamAppendRequest[];
  conflictCount: number;
}> {
  const paths = statePaths(home, workspacesRoot);
  saveMachineJson(paths, {
    machineId: 'm-seq-test',
    token: 'a'.repeat(64),
    teamId: 'team-1',
    serverUrl: 'http://127.0.0.1:1',
  });

  const runEpoch = opts.runEpoch ?? 1;
  const frame: Record<string, unknown> = {
    type: 'oar.worker',
    sessionId: opts.sessionId,
    runtime: 'antigravity',
    model: 'gemini-2.5-pro',
    prompt: 'Inspect the repository',
    workspace: {
      repoKind: 'local',
      projectId: 'proj-seq-1',
      localPath: localRepoDir,
      baseBranch: 'main',
    },
    runEpoch,
    clientMessageId: `cm-${opts.sessionId}-${runEpoch}`,
    commitIdentity: { name: 'Owner', email: 'cairn@localhost' },
  };

  const statusBodies: Array<Record<string, unknown>> = [];
  const appendBodies: StreamAppendRequest[] = [];
  let conflictCount = 0;
  const ac = new AbortController();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let closed = false;

  const maybeFinish = () => {
    if (closed) return;
    const terminalCount = statusBodies.filter(
      (b) => b.status === 'failed' || b.status === 'completed',
    ).length;
    if (terminalCount >= 1) {
      closed = true;
      setTimeout(() => {
        try {
          streamController?.close();
        } catch {}
        ac.abort();
      }, 20);
    }
  };

  const sseBody = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
      const enc = new TextEncoder();
      controller.enqueue(
        enc.encode(`data: ${JSON.stringify({ type: 'hello', connectionId: 'conn-seq-1' })}\n\n`),
      );
      controller.enqueue(enc.encode(`data: ${JSON.stringify(frame)}\n\n`));
      const fallback = setTimeout(() => {
        if (!closed) {
          closed = true;
          try {
            controller.close();
          } catch {}
          ac.abort();
        }
      }, 15_000);
      fallback.unref?.();
    },
  });

  let nextExpectedSeq = opts.preexistingRecords ?? 0;
  let globalSeq = nextExpectedSeq;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.includes('/api/machine/credential/')) return new Response('not found', { status: 404 });
    if (url.endsWith('/api/machine/presence'))
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    if (url.includes('/workspaces/reclaimable'))
      return new Response(JSON.stringify({ conversationIds: [] }), { status: 200 });
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/append')) {
      const appendBody = JSON.parse(String(init?.body ?? '{}')) as StreamAppendRequest;
      for (const record of appendBody.records) {
        if (record.oarSeq < nextExpectedSeq) {
          conflictCount += 1;
          return new Response(
            JSON.stringify({
              error: `stream sequence conflict for session ${appendBody.sessionId} epoch ${appendBody.runEpoch} seq ${record.oarSeq}`,
              reason: 'stream_sequence_conflict',
            }),
            { status: 409 },
          );
        }
        if (record.oarSeq > nextExpectedSeq) {
          return new Response(
            JSON.stringify({
              error: 'stream sequence gap',
              reason: 'stream_sequence_gap',
              expectedSeq: nextExpectedSeq,
              actualSeq: record.oarSeq,
            }),
            { status: 409 },
          );
        }
        nextExpectedSeq += 1;
      }
      globalSeq += appendBody.records.length;
      appendBodies.push(appendBody);
      return new Response(
        JSON.stringify({
          sessionId: appendBody.sessionId,
          runEpoch: appendBody.runEpoch,
          accepted: appendBody.records.length,
          duplicates: 0,
          lastGlobalSeq: globalSeq,
        }),
        { status: 200 },
      );
    }
    if (url.includes('/api/machine/oar/sessions/') && url.endsWith('/status')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      statusBodies.push(body);
      maybeFinish();
      return new Response(
        JSON.stringify({
          session: {
            id: body.sessionId,
            teamId: 'team-1',
            kind: 'worker',
            runtime: 'antigravity',
            runtimeSessionId:
              typeof body.runtimeSessionId === 'string' ? body.runtimeSessionId : null,
            machineId: 'm-seq-test',
            status: body.status,
            runEpoch,
            nextGlobalSeq: globalSeq + 1,
            epochCursors: {},
            checkpointEveryRecords: 100,
            disposeAfterIdleMs: null,
            createdAt: 0,
            updatedAt: 0,
            closedAt: null,
          },
        }),
        { status: 200 },
      );
    }
    if (url.endsWith('/api/machine/stream')) {
      return new Response(sseBody, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    }
    if (url.endsWith('/api/machine/offline'))
      return new Response(JSON.stringify({ applied: true }), { status: 200 });
    return new Response('{}', { status: 200 });
  };

  const handle = await connectOarMachineRunner({
    machineTools: createMachineToolService({
      serverUrl: 'http://127.0.0.1:1',
      profilesRoot: join(home, 'browser-profiles'),
    }),
    config: {
      home,
      workspacesDir: workspacesRoot,
      serverUrl: 'http://127.0.0.1:1',
      name: 'seq-runner',
      foreground: true,
      skillsDir: join(home, 'skills'),
      hookTimeoutMs: 5_000,
    },
    paths,
    logger,
    signal: ac.signal,
    release: { version: null, autoUpdate: () => DEV_AUTO_UPDATE },
    fetchImpl,
    probeCapabilities: async () => ({}),
    worker: {
      adapter: {
        createClient: () => opts.client,
        lifecycle: { keepaliveTtlMs: 10, ...opts.lifecycle },
      },
      sleep: async () => {},
      initialBackoffMs: 1,
      maxBackoffMs: 1,
    },
  });

  await handle.done;
  return { statusBodies, appendBodies, conflictCount };
}

describe('OAR worker session oarSeq continuity after workspace_checkout (#7475)', () => {
  beforeEach(async () => {
    stubOutInheritedGitConfig();
    tmpRoot = testTempDir('oar-worker-checkout-seq-');
    home = join(tmpRoot, 'home');
    workspacesRoot = join(tmpRoot, 'workspaces');
    localRepoDir = join(tmpRoot, 'owner-repo');
    mkdirSync(home, { recursive: true });
    mkdirSync(workspacesRoot, { recursive: true });
    mkdirSync(localRepoDir, { recursive: true });
    logger = fakeLogger();
    await runGit(['init', '-b', 'main'], { cwd: localRepoDir });
    writeFileSync(join(localRepoDir, 'README.md'), '# local project\n');
    await runGit(['add', '-A'], { cwd: localRepoDir });
    await runGit(['commit', '-m', 'initial commit'], {
      cwd: localRepoDir,
      env: commitEnv(IDENTITY),
    });
  });

  test('continues oarSeq cleanly from the workspace_checkout record through a real session', async () => {
    const session = new FakeCompletingSession('native-seq-1');
    const { statusBodies, appendBodies, conflictCount } = await runRealSessionThroughRunner({
      sessionId: '01a0b880-7475-7000-8000-000000000001',
      client: availableClient(session),
    });

    expect(conflictCount).toBe(0);
    expect(statusBodies.map((b) => b.status)).toContain('completed');
    expect(statusBodies.map((b) => b.status)).not.toContain('failed');
    const allRecords = appendBodies.flatMap((body) => body.records);
    expect(allRecords.length).toBeGreaterThanOrEqual(3);
    expect(allRecords.map((record) => record.oarSeq)).toEqual(allRecords.map((_, i) => i));
    expect(allRecords[0]).toMatchObject({
      oarSeq: 0,
      kind: 'tool',
      payload: { name: 'workspace_checkout', output: { status: 'ok' } },
    });
    expect(allRecords[1]?.oarSeq).toBe(1);
    expect(session.promptCalls).toEqual(['Inspect the repository']);
  });

  test('continues oarSeq when preexisting records occupy earlier slots in the same epoch', async () => {
    const session = new FakeCompletingSession('native-seq-2');
    const { statusBodies, appendBodies } = await runRealSessionThroughRunner({
      sessionId: '01a0b880-7475-7000-8000-000000000002',
      preexistingRecords: 4,
      client: availableClient(session),
    });

    expect(statusBodies.map((b) => b.status)).toContain('completed');
    expect(statusBodies.map((b) => b.status)).not.toContain('failed');
    const allRecords = appendBodies.flatMap((body) => body.records);
    expect(allRecords[0]).toMatchObject({
      oarSeq: 4,
      kind: 'tool',
      payload: { name: 'workspace_checkout', output: { status: 'ok' } },
    });
    expect(allRecords.map((record) => record.oarSeq)).toEqual(allRecords.map((_, i) => 4 + i));
  });

  test('continues oarSeq in a new epoch even when persisted state exists from a prior epoch', async () => {
    const session = new FakeCompletingSession('native-seq-3');
    const { statusBodies, appendBodies, conflictCount } = await runRealSessionThroughRunner({
      sessionId: '01a0b880-7475-7000-8000-000000000003',
      runEpoch: 2,
      client: availableClient(session),
      lifecycle: {
        persistedState: {
          sessionId: '01a0b880-7475-7000-8000-000000000003',
          runEpoch: 1,
          nextOarSeq: 9,
          nativeSessionId: 'native-seq-prev',
          lastAckedGlobalSeq: 9,
          phase: 'disposed',
          cleanupPending: false,
        },
      },
    });

    expect(conflictCount).toBe(0);
    expect(statusBodies.map((b) => b.status)).toContain('completed');
    expect(statusBodies.map((b) => b.status)).not.toContain('failed');
    const allRecords = appendBodies.flatMap((body) => body.records);
    expect(allRecords[0]).toMatchObject({
      oarSeq: 0,
      kind: 'tool',
      payload: { name: 'workspace_checkout', output: { status: 'ok' } },
    });
    expect(allRecords.map((record) => record.oarSeq)).toEqual(allRecords.map((_, i) => i));
  });

  test('continues oarSeq on pump fallback when runtime installation is unavailable after checkout', async () => {
    const client: OarRuntimeClient = {
      probeInstallation: async () => ({
        kind: 'not_found',
        searched: ['/opt/agy'],
      }),
      openSession: async () => {
        throw new Error('should not open');
      },
    };

    const { statusBodies, appendBodies, conflictCount } = await runRealSessionThroughRunner({
      sessionId: '01a0b880-7475-7000-8000-000000000004',
      client,
    });

    expect(conflictCount).toBe(0);
    expect(statusBodies.at(-1)).toMatchObject({ status: 'failed' });
    const allRecords = appendBodies.flatMap((body) => body.records);
    expect(allRecords.length).toBeGreaterThanOrEqual(2);
    expect(allRecords[0]).toMatchObject({
      oarSeq: 0,
      kind: 'tool',
      payload: { name: 'workspace_checkout', output: { status: 'ok' } },
    });
    expect(allRecords.map((record) => record.oarSeq)).toEqual(allRecords.map((_, i) => i));
  });
});
