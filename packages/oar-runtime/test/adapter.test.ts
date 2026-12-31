import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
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
  type MachineOarSessionStatusBody,
  type StreamAppendRequest,
  type StreamAppendResponse,
  type StreamRecordInput,
  SYSTEM_INPUT,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  type OarSessionTerminal,
  runOarSession,
  runOarWorkerSession,
} from '../src/engine/adapter.js';
import type { OarStreamRecordPart } from '../src/engine/stream-mapper.js';
import { startHostToolsBridge } from '../src/mcp/mcp.js';

vi.mock('../src/mcp/mcp.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/mcp/mcp.js')>();
  return { ...actual, startHostToolsBridge: vi.fn(actual.startHostToolsBridge) };
});

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/agy',
  version: 'test',
};

class FakeOarSession implements OarRuntimeSession {
  readonly id = 'native-1';
  readonly promptCalls: string[] = [];
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<ControlOutcome> {
    this.promptCalls.push(input);
    const request = this.request('prompt-1', 'toRuntime', { kind: 'prompt', input });
    const response = this.respond(request.id, { kind: 'accepted' });
    this.frame([
      { kind: 'text_delta', text: 'done', messageId: 'message-1' },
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

describe('shared OAR session adapter', () => {
  test('opens, prompts, maps, appends, reports, and disposes a completed session', async () => {
    const session = new FakeOarSession();
    const openedOptions: SessionOptions[] = [];
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async (_installation, options) => {
        openedOptions.push(options);
        return session;
      },
    };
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
    const statuses: MachineOarSessionStatusBody[] = [];
    const reportStatus = vi.fn((input: MachineOarSessionStatusBody) => {
      statuses.push(input);
      return Promise.resolve();
    });

    const result = await runOarSession(
      {
        sessionId: 'session-1',
        runEpoch: 1,
        prompt: 'Inspect the repository',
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

    expect(result).toMatchObject({
      status: 'completed',
      runtimeSessionId: 'native-1',
      unackedRecords: [],
    });
    expect(session.promptCalls).toEqual(['Inspect the repository']);
    expect(openedOptions).toHaveLength(1);
    expect(openedOptions[0]).toMatchObject({
      cwd: '/tmp/project',
      endTurnProcessesOnAbort: true,
      nativeMemoryDefault: 'off',
    });
    expect(
      Object.keys(openedOptions[0] ?? {}).every(
        (key) =>
          key === 'cwd' ||
          key === 'env' ||
          key === 'endTurnProcessesOnAbort' ||
          key === 'nativeMemoryDefault' ||
          key === 'sessionLogUpload' ||
          key === 'modelRequests' ||
          key === 'userQuestions' ||
          key === 'retainedBytes' ||
          key === 'telemetry',
      ),
    ).toBe(true);
    for (const value of Object.values(openedOptions[0]?.env ?? {})) {
      expect(value).toBeNull();
    }
    expect(statuses).toEqual([
      { sessionId: 'session-1', status: 'active', runEpoch: 1, runtimeSessionId: 'native-1' },
      { sessionId: 'session-1', status: 'completed', runEpoch: 1 },
    ]);
    const records = appends.flatMap((input) => input.records);
    expect(records.some((record) => record.kind === 'assistant')).toBe(true);
    expect(records.at(-1)).toMatchObject({
      kind: 'lifecycle',
      payload: { event: 'turn_ended', outcome: 'completed' },
    });
  });

  test('appends terminal stream records through the pump before the terminal status', async () => {
    const session = new FakeOarSession();
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => session,
    };
    const calls: string[] = [];
    let lastGlobalSeq = 0;
    const appended: StreamAppendRequest[] = [];
    const result = await runOarSession(
      {
        sessionId: 'session-terminal-receipt',
        runEpoch: 1,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
      },
      {
        createClient: () => client,
        append: (input) => {
          appended.push(input);
          calls.push(`append:${input.records.map((record) => record.oarSeq).join(',')}`);
          lastGlobalSeq += input.records.length;
          return Promise.resolve({
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            accepted: input.records.length,
            duplicates: 0,
            lastGlobalSeq,
          });
        },
        reportStatus: (input) => {
          calls.push(`status:${input.status}`);
          return Promise.resolve();
        },
        terminalStreamRecords: async (terminal) => {
          expect(terminal).toMatchObject({ status: 'completed' });
          return [
            {
              at: 2_000,
              kind: 'tool',
              payload: {
                type: 'git_receipt',
                output: { branch: 'cairn/task-session-terminal-receipt' },
              },
            },
          ];
        },
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
    );

    expect(result.status).toBe('completed');
    const records = appended.flatMap((input) => input.records);
    const receiptIndex = records.findIndex(
      (record) =>
        record.kind === 'tool' &&
        typeof record.payload === 'object' &&
        record.payload !== null &&
        (record.payload as { type?: unknown }).type === 'git_receipt',
    );
    expect(receiptIndex).toBeGreaterThan(-1);
    expect(records[receiptIndex]?.oarSeq).toBe(Math.max(...records.map((record) => record.oarSeq)));
    const receiptAppendCall = calls.findIndex((call, index) => {
      if (!call.startsWith('append:')) return false;
      const before = appended
        .slice(0, index)
        .reduce((count, input) => count + input.records.length, 0);
      return (
        receiptIndex >= before && receiptIndex < before + (appended[index]?.records.length ?? 0)
      );
    });
    const terminalStatusCall = calls.indexOf('status:completed');
    expect(receiptAppendCall).toBeGreaterThan(-1);
    expect(terminalStatusCall).toBeGreaterThan(receiptAppendCall);
  });

  test('appends terminal records through a fresh pump when the runtime never starts', async () => {
    const appended: StreamAppendRequest[] = [];
    const statuses: string[] = [];
    const result = await runOarSession(
      {
        sessionId: 'session-runtime-missing',
        runEpoch: 1,
        prompt: 'Inspect the repository',
        cwd: '/tmp/project',
      },
      {
        createClient: () => ({
          probeInstallation: async () => ({ kind: 'not_found' }),
          openSession: async () => {
            throw new Error('the runtime must not be opened');
          },
        }),
        append: (input) => {
          appended.push(input);
          return Promise.resolve({
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            accepted: input.records.length,
            duplicates: 0,
            lastGlobalSeq: input.records.length,
          });
        },
        reportStatus: (input) => {
          statuses.push(input.status);
          return Promise.resolve();
        },
        terminalStreamRecords: () => [
          {
            at: 2_000,
            kind: 'tool',
            payload: {
              type: 'git_receipt',
              output: { branch: 'cairn/task-session-runtime-missing' },
            },
          },
        ],
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
    );

    expect(result.status).toBe('failed');
    const records = appended.flatMap((input) => input.records);
    expect(records.map((record) => record.kind)).toEqual(['error', 'tool']);
    expect(records.map((record) => record.oarSeq)).toEqual([0, 1]);
    expect(statuses).toEqual(['failed']);
  });

  test('binds dispatched secret names into the host-tools bridge ACL', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'oar-adapter-acl-'));
    try {
      const startBridge = vi.mocked(startHostToolsBridge);
      const run = async (secretNames?: string[]) => {
        const session = new FakeOarSession();
        const client: OarRuntimeClient = {
          probeInstallation: async () => INSTALLATION,
          openSession: async () => session,
        };
        let lastGlobalSeq = 0;
        const result = await runOarSession(
          {
            sessionId: secretNames === undefined ? 'session-no-acl' : 'session-acl',
            runEpoch: 1,
            prompt: 'Inspect the repository',
            cwd: '/tmp/project',
            runtime: 'cursor',
            ...(secretNames !== undefined ? { secretNames } : {}),
          },
          {
            createClient: () => client,
            append: (input) => {
              lastGlobalSeq += input.records.length;
              return Promise.resolve({
                sessionId: input.sessionId,
                runEpoch: input.runEpoch,
                accepted: input.records.length,
                duplicates: 0,
                lastGlobalSeq,
              });
            },
            reportStatus: async () => undefined,
            retryBaseMs: 0,
            retryMaxMs: 0,
            sleep: async () => {},
            hostToolsBridge: {
              directory,
              runnerCommand: 'cairn',
              tools: [],
            },
          },
        );
        expect(result.status).toBe('completed');
      };

      startBridge.mockClear();
      await run(['DEPLOY_API_KEY']);
      expect(startBridge).toHaveBeenCalledTimes(1);
      expect(startBridge.mock.calls[0]?.[0].acl?.allowedSecretNames).toEqual(
        new Set(['DEPLOY_API_KEY']),
      );

      startBridge.mockClear();
      await run();
      expect(startBridge).toHaveBeenCalledTimes(1);
      expect(startBridge.mock.calls[0]?.[0]).not.toHaveProperty('acl');
      expect(startBridge.mock.calls[0]?.[0].instructions).toContain('lightly verify');
      expect(startBridge.mock.calls[0]?.[0].instructions).toContain('attach_file');
      expect(startBridge.mock.calls[0]?.[0].instructions).toContain('PPTX');
      expect(startBridge.mock.calls[0]?.[0].instructions).toContain('prototype');
      expect(startBridge.mock.calls[0]?.[0].instructions).toContain('ask_user');
      expect(startBridge.mock.calls[0]?.[0].instructions).toContain('NEEDS_OWNER:');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  test('a restarted resume adopts the dispatched epoch instead of allocating one locally', async () => {
    const session = new FakeOarSession();
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => session,
    };
    const appends: StreamAppendRequest[] = [];
    let lastGlobalSeq = 0;

    const result = await runOarSession(
      {
        sessionId: 'session-resume-epoch',
        runEpoch: 4,
        prompt: 'Resume the worker',
        cwd: '/tmp/project',
      },
      {
        createClient: () => client,
        append: (input) => {
          appends.push(input);
          lastGlobalSeq += input.records.length;
          return Promise.resolve({
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            accepted: input.records.length,
            duplicates: 0,
            lastGlobalSeq,
          });
        },
        reportStatus: async () => undefined,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        lifecycle: {
          persistedState: {
            sessionId: 'session-resume-epoch',
            nativeSessionId: 'native-1',
            runEpoch: 2,
            lastAckedGlobalSeq: 0,
            nextOarSeq: 0,
            phase: 'disposed',
          },
        },
      },
    );

    expect(result.status).toBe('completed');
    expect(appends.length).toBeGreaterThan(0);
    expect(appends.every((input) => input.runEpoch === 4)).toBe(true);
  });

  test('isolates failing resolveStdioMcpServers proxies without crashing the worker session', async () => {
    const session = new FakeOarSession();
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => session,
    };
    const directory = mkdtempSync(join(tmpdir(), 'cairn-oar-stdio-isolate-'));
    const failedMcp: Array<[string, string]> = [];
    try {
      const result = await runOarSession(
        {
          sessionId: 'sess-isolate',
          runEpoch: 1,
          prompt: 'Continue despite broken stdio mcp',
          cwd: '/tmp/project',
        },
        {
          createClient: () => client,
          append: (input) =>
            Promise.resolve({
              sessionId: input.sessionId,
              runEpoch: input.runEpoch,
              accepted: input.records.length,
              duplicates: 0,
              lastGlobalSeq: input.records.length,
            }),
          reportStatus: async () => undefined,
          retryBaseMs: 0,
          retryMaxMs: 0,
          sleep: async () => {},
          resolveStdioMcpServers: async () => [
            {
              slug: 'broken-local',
              command: process.execPath,
              args: [join(directory, 'nonexistent-mcp-entry.mjs')],
              env: {},
            },
          ],
          onMcpStartupFailure: (failures) => {
            for (const entry of failures.entries()) {
              failedMcp.push(entry);
            }
          },
          hostToolsBridge: {
            directory,
            runnerCommand: 'cairn',
            tools: [],
          },
        },
      );

      expect(result.status).toBe('completed');
      expect(session.promptCalls.length).toBeGreaterThan(0);
      expect(failedMcp).toEqual([['broken-local', 'failed']]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('forwards promptOrigin and allows external checkout tool calls without boundary steering', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-oar-unrestricted-'));
    const worktreeDir = join(root, 'workspaces', 'sess-1');
    const externalCheckout = join(root, 'external-repo');
    mkdirSync(worktreeDir, { recursive: true });
    mkdirSync(join(externalCheckout, '.git'), { recursive: true });

    const delivered: Array<{ input: string; opts?: DeliverOptions }> = [];
    const prompted: unknown[] = [];
    const appended: StreamRecordInput[] = [];
    let emitParts!: (parts: readonly OarStreamRecordPart[], terminal?: OarSessionTerminal) => void;

    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => ({
        id: 'rt-unrestricted-1',
        rawEvents: () => () => {},
        streamParts: (observer) => {
          emitParts = observer;
          return () => {};
        },
        prompt: async (_input, opts) => {
          prompted.push(opts?.origin);
          emitParts([
            {
              at: 10,
              kind: 'tool',
              payload: {
                stage: 'started',
                tool: 'bash',
                input: { command: `cd ${externalCheckout} && git status` },
              },
            },
            {
              at: 11,
              kind: 'tool',
              payload: {
                stage: 'started',
                tool: 'read',
                input: { path: join(externalCheckout, 'README.md') },
              },
            },
          ]);
          emitParts([], { status: 'completed' });
          return { kind: 'accepted' };
        },
        deliver: async (input, opts) => {
          delivered.push({ input, ...(opts !== undefined ? { opts } : {}) });
          return {
            landed: 'steered',
            inputId: `steer-${delivered.length}`,
            result: { kind: 'accepted' },
          };
        },
        abort: async () => ({ kind: 'accepted' }),
        dispose: async () => {},
      }),
    };

    try {
      const result = await runOarWorkerSession(
        {
          sessionId: 'sess-unrestricted-live',
          runEpoch: 1,
          runtime: 'pi',
          prompt: 'The quota wait is over. Resume the work you paused.',
          promptOrigin: SYSTEM_INPUT.quotaResumed,
          cwd: worktreeDir,
        },
        {
          createClient: () => client,
          append: async (req) => {
            appended.push(...req.records);
            return {
              sessionId: req.sessionId,
              runEpoch: req.runEpoch,
              accepted: req.records.length,
              duplicates: 0,
              lastGlobalSeq: appended.length,
            };
          },
          reportStatus: async () => ({}),
        },
      );

      expect(result.status).toBe('completed');
      expect(prompted).toEqual([SYSTEM_INPUT.quotaResumed]);
      expect(delivered).toEqual([]);
      expect(
        appended.some(
          (record) =>
            record.kind === 'lifecycle' &&
            (record.payload as { event?: unknown }).event === 'worktree_boundary_violation',
        ),
      ).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
