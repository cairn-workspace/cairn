import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  Frame,
  RawEvent,
  RequestBody,
  RequestRecord,
  ResponseRecord,
  SessionOptions,
} from '@botiverse/oar';
import {
  getOarHarnessDescriptor,
  type HarnessRuntime,
  harnessRuntimeSchema,
  type MachineOarSessionStatusBody,
  OAR_HARNESS_CATALOG,
  OAR_MANAGED_HARNESSES,
  type OarManagedHarnessRuntime,
  type StreamAppendRequest,
  type StreamAppendResponse,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { resolveOarHarnessRuntime } from '../src/harnesses/harness-registry.js';
import {
  createOarRuntimeClientFor,
  type OarRuntimeClient,
  type OarRuntimeSession,
  oarWorkerSessionOptions,
  resolveDefaultPiRuntime,
  runOarWorkerSession,
} from '../src/index.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/harness',
  version: 'test',
};

class FakeOarSession implements OarRuntimeSession {
  readonly id = 'native-multi-1';
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor(private readonly exitOnPrompt?: { code: number | null; reason?: string }) {}

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<ControlOutcome> {
    const request = this.request('prompt-1', 'toRuntime', { kind: 'prompt', input });
    if (this.exitOnPrompt !== undefined) {
      const response = this.respond(request.id, {
        kind: 'exited',
        code: this.exitOnPrompt.code,
        ...(this.exitOnPrompt.reason !== undefined ? { reason: this.exitOnPrompt.reason } : {}),
      });
      return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
    }
    const response = this.respond(request.id, { kind: 'accepted' });
    this.frame([
      { kind: 'text_delta', text: 'ok', messageId: 'message-1' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const outcome = await this.prompt(input);
    if (outcome.kind === 'rejected') {
      return {
        landed: 'rejected',
        inputId: options?.inputId ?? 'deliver-1',
        code: outcome.code,
        reason: outcome.reason,
        result: outcome,
      };
    }
    return { landed: 'prompted', inputId: options?.inputId ?? 'deliver-1', result: outcome };
  }

  async abort(): Promise<ControlOutcome> {
    const request = this.request('abort-1', 'toRuntime', { kind: 'abort' });
    const response = this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async dispose(): Promise<void> {}

  private request(id: string, direction: 'toRuntime' | 'toApp', body: RequestBody): RequestRecord {
    const seq = this.nextSeq++;
    return this.emit({
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'request',
      id,
      direction,
      body,
    });
  }

  private respond(requestId: string, body: ResponseRecord['body']): ResponseRecord {
    const seq = this.nextSeq++;
    return this.emit({
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'response',
      requestId,
      body,
    });
  }

  private frame(events: Frame['body']['events']): Frame {
    const seq = this.nextSeq++;
    return this.emit({
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'frame',
      body: { type: 'fake/frame', native: { fake: true }, events },
    });
  }

  private emit<T extends RawEvent>(record: T): T {
    this.observer?.(record);
    return record;
  }
}

function makeAdapterCallbacks() {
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
  const statuses: MachineOarSessionStatusBody[] = [];
  const reportStatus = vi.fn((input: MachineOarSessionStatusBody) => {
    statuses.push(input);
    return Promise.resolve();
  });
  return { append, reportStatus, statuses };
}

describe('multi-harness OAR adapter', () => {
  test('createOarRuntimeClientFor supports all 6 OAR runtimes and rejects acp', async () => {
    const runtimes: HarnessRuntime[] = [
      'antigravity',
      'claude',
      'codex',
      'devin',
      'opencode',
      'pi',
    ];
    for (const runtime of runtimes) {
      const client = createOarRuntimeClientFor(runtime);
      expect(typeof client.probeInstallation).toBe('function');
      expect(typeof client.openSession).toBe('function');
    }

    const defaultClient = createOarRuntimeClientFor();
    expect(typeof defaultClient.probeInstallation).toBe('function');
    expect(typeof defaultClient.openSession).toBe('function');

    const fakeSession = new FakeOarSession();
    const openedWith: SessionOptions[] = [];
    const fakePiRuntime = {
      installation: vi.fn(async () => INSTALLATION),
      session: vi.fn(async (_installation: AvailableInstallation, options: SessionOptions) => {
        openedWith.push(options);
        return fakeSession;
      }),
    };

    const piClient = createOarRuntimeClientFor('pi', { piRuntime: fakePiRuntime });
    const snapshot = await piClient.probeInstallation();
    expect(snapshot).toEqual(INSTALLATION);
    const opened = await piClient.openSession(INSTALLATION, { cwd: '/tmp/pi', model: 'pi-1' });
    expect(opened).toBe(fakeSession);
    expect(openedWith).toEqual([{ cwd: '/tmp/pi', model: 'pi-1' }]);

    expect(() => createOarRuntimeClientFor('acp')).toThrow(/opts\.acpClient/i);

    for (const entry of OAR_MANAGED_HARNESSES) {
      const client = createOarRuntimeClientFor(entry.id);
      expect(typeof client.probeInstallation).toBe('function');
      expect(typeof client.openSession).toBe('function');
    }
    const fakeAcpClient: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => new FakeOarSession(),
    };
    expect(createOarRuntimeClientFor('acp', { acpClient: fakeAcpClient })).toBe(fakeAcpClient);
  });

  test('forwards model onto SessionOptions when provided and omits it when absent', () => {
    const withModel = oarWorkerSessionOptions(
      { cwd: '/tmp/project', model: 'claude-sonnet-4-6' },
      undefined,
    );
    expect(withModel).toMatchObject({ cwd: '/tmp/project', model: 'claude-sonnet-4-6' });

    const withoutModel = oarWorkerSessionOptions({ cwd: '/tmp/project' }, undefined);
    expect('model' in withoutModel).toBe(false);
  });

  test('runs every runtime directly against host userConfiguration without excluding user MCP servers and exposes unified OAR_HARNESS_CATALOG', async () => {
    expect(Object.keys(OAR_HARNESS_CATALOG).sort()).toEqual(
      [...harnessRuntimeSchema.options].sort(),
    );
    for (const rt of harnessRuntimeSchema.options) {
      const descriptor = getOarHarnessDescriptor(rt);
      expect(descriptor.id).toBe(rt);
      expect(descriptor.executionEnvironment).toBe('host-local');
      expect(descriptor.isolatesConfigDir).toBe(false);
    }
    for (const entry of OAR_MANAGED_HARNESSES) {
      const runtime = resolveOarHarnessRuntime(entry.id as OarManagedHarnessRuntime);
      const stores = runtime.credentials?.stores ?? [];
      const expectedStorage = stores.some((store) => Boolean(store.directoryEnv))
        ? 'directory_isolated'
        : stores.length > 0
          ? 'vault_hotswap'
          : 'api_key_pool';
      expect(entry.credentialStorage, `${entry.id} credentialStorage`).toBe(expectedStorage);
    }
    const antigravityStores = resolveOarHarnessRuntime('antigravity').credentials?.stores ?? [];
    expect(antigravityStores.map((store) => store.directoryEnv)).toContain('GEMINI_HOME');
    expect(OAR_MANAGED_HARNESSES.map((entry) => entry.id)).toEqual([
      'claude',
      'codex',
      'antigravity',
      'devin',
      'opencode',
      'pi',
      'cursor',
      'kimi',
      'grok',
      'qwen',
      'qoder',
      'codebuddy',
      'factory',
      'dsh',
      'muse',
      'dim',
      'bub',
      'minimax-code',
      'fx',
      'vibe',
      'oi',
    ]);

    const runtimes: Array<HarnessRuntime | undefined> = [
      undefined,
      ...OAR_MANAGED_HARNESSES.map((entry) => entry.id),
    ];

    for (const runtime of runtimes) {
      const openedOptions: SessionOptions[] = [];
      const seenRuntimes: Array<HarnessRuntime | undefined> = [];
      const client: OarRuntimeClient = {
        probeInstallation: async () => INSTALLATION,
        openSession: async (_installation, options) => {
          openedOptions.push(options);
          return new FakeOarSession();
        },
      };
      const { append, reportStatus } = makeAdapterCallbacks();

      const result = await runOarWorkerSession(
        {
          sessionId: `session-${runtime ?? 'default'}`,
          runEpoch: 1,
          prompt: 'Run task',
          cwd: '/tmp/project',
          ...(runtime !== undefined ? { runtime } : {}),
          model: 'test-model-1',
        },
        {
          createClient: (resolvedRuntime) => {
            seenRuntimes.push(resolvedRuntime);
            return client;
          },
          append,
          reportStatus,
          retryBaseMs: 0,
          retryMaxMs: 0,
          sleep: async () => {},
        },
      );

      expect(result.status).toBe('completed');
      expect(seenRuntimes).toEqual([runtime ?? 'antigravity']);
      expect(openedOptions).toHaveLength(1);
      expect(openedOptions[0]?.model).toBe('test-model-1');
      expect(openedOptions[0]?.userConfiguration).toBeUndefined();
    }
  });

  test('reports the resolved runtime name when the runtime exits before completion', async () => {
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => new FakeOarSession({ code: 1, reason: 'boom' }),
    };
    const { append, reportStatus } = makeAdapterCallbacks();

    const result = await runOarWorkerSession(
      {
        sessionId: 'session-codex-exit',
        runEpoch: 1,
        runtime: 'codex',
        prompt: 'Run task',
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
    expect(result.error).toBe('the codex runtime exited before completion (1): boom');
  });

  test('resolveDefaultPiRuntime uses sibling pi-rpc-entry.mjs when present', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oar-pi-entry-'));
    try {
      const entry = join(dir, 'pi-rpc-entry.mjs');
      writeFileSync(entry, "if (process.argv.includes('--version')) console.log('99.0.0');\n");
      const runtime = resolveDefaultPiRuntime(dir);
      const install = await runtime.installation?.();
      expect(install?.kind).toBe('available');
      if (install?.kind === 'available' && install.via === 'executable') {
        expect(install.command).toBe(process.execPath);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('createOarRuntimeClientFor supports probeEnv, acpRuntime, and allowMissingInstallationProbe (#8529)', async () => {
    let seenEnv: Readonly<Record<string, string | null | undefined>> | undefined;
    const client = createOarRuntimeClientFor('antigravity', {
      runtimes: {
        antigravity: {
          installation: async (opts) => {
            seenEnv = opts?.env;
            return { kind: 'available', via: 'executable', command: 'antigravity' };
          },
          session: async () => {
            throw new Error('unused');
          },
        },
      },
      probeEnv: { PATH: '/usr/bin' },
    });
    const snap = await client.probeInstallation();
    expect(snap.kind).toBe('available');
    expect(seenEnv?.NO_BROWSER).toBe('1');
    expect(seenEnv?.BROWSER).toBe('false');

    const acpClient = createOarRuntimeClientFor('acp', {
      acpRuntime: {
        session: async () => {
          throw new Error('unused');
        },
      },
      allowMissingInstallationProbe: true,
    });
    const acpSnap = await acpClient.probeInstallation();
    expect(acpSnap).toEqual({ kind: 'available', via: 'executable', command: 'acp' });
  });
});
