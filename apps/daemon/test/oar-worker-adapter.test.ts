import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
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
import { UnsupportedOptionError } from '@botiverse/oar';
import type { OarStreamRecordPart } from '@cairn/oar-runtime';
import type {
  MachineOarSessionStatusBody,
  StreamAppendRequest,
  StreamAppendResponse,
} from '@cairn/shared';
import { machineStreamEventSchema } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MachineApiError } from '../src/machine-client.js';
import { buildCredentialFreeMcpServers, type HostToolDefinition } from '../src/runtime/oar/mcp.js';
import type { OarRuntimeClient, OarRuntimeSession } from '../src/runtime/oar/worker-adapter.js';
import {
  createOarWorkerLifecycle,
  mapOarRawEvent,
  OarWorkerControl,
  runOarWorkerSession,
} from '../src/runtime/oar/worker-adapter.js';
import type {
  WorkerLifecycleClock,
  WorkerPersistedState,
} from '../src/runtime/oar/worker-lifecycle.js';
import { OarWorkerSessionDispatcher } from '../src/runtime/oar/worker-stream.js';
import { OarWorkerInputQueue } from '../src/runtime/oar/worker-stream-dispatcher.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/agy',
  version: '1.5.25',
};

const DISPATCH = {
  sessionId: 'session-1',
  runEpoch: 1,
  prompt: 'Inspect the repository',
  cwd: '/tmp/project',
  clientMessageId: 'client-1',
};

class FakeOarSession implements OarRuntimeSession {
  readonly id: string;
  readonly promptCalls: string[] = [];
  readonly deliverCalls: { input: string; inputId: string | undefined }[] = [];
  readonly cursors: unknown[] = [];
  readonly log: RawEvent[] = [];
  disposed = false;
  promptBehavior: 'complete' | 'reject' = 'complete';
  disposeEmitter: (() => void) | undefined;
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor(id = 'agy-native-1') {
    this.id = id;
    const open = this.request('open-1', 'toRuntime', { kind: 'open', placement: 'auto' });
    this.respond(open.id, { kind: 'opened', placement: 'isolated' });
  }

  rawEvents(observer: (record: RawEvent) => void, cursor?: unknown): () => void {
    this.observer = observer;
    this.cursors.push(cursor);
    const afterSeq = (cursor as { afterSeq?: number } | undefined)?.afterSeq;
    if (afterSeq !== undefined) {
      for (const record of this.log) {
        if (record.seq > afterSeq) observer(record);
      }
    }
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<ControlOutcome> {
    this.promptCalls.push(input);
    const request = this.request('prompt-1', 'toRuntime', { kind: 'prompt', input });
    if (this.promptBehavior === 'reject') {
      const response = this.respond(request.id, {
        kind: 'rejected',
        code: 'runtime_refused',
        reason: 'fake prompt refusal',
      });
      return {
        kind: 'rejected',
        seq: request.seq,
        requestId: request.id,
        code: 'runtime_refused',
        reason: 'fake prompt refusal',
        request,
        response,
      };
    }
    const response = this.respond(request.id, { kind: 'accepted' });
    this.frame([
      { kind: 'text_delta', text: 'done', messageId: 'message-1' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const inputId = options?.inputId ?? 'deliver-1';
    this.deliverCalls.push({ input, inputId: options?.inputId });
    this.promptCalls.push(input);
    const request = this.request(`deliver-${this.deliverCalls.length}`, 'toRuntime', {
      kind: 'prompt',
      input,
    });
    if (this.promptBehavior === 'reject') {
      const response = this.responseRecord(request.id, {
        kind: 'rejected',
        code: 'runtime_refused',
        reason: 'fake prompt refusal',
      });
      setTimeout(() => this.emit(response), 0);
      return {
        landed: 'rejected',
        inputId,
        code: 'runtime_refused',
        reason: 'fake prompt refusal',
        result: {
          kind: 'rejected',
          seq: request.seq,
          requestId: request.id,
          code: 'runtime_refused',
          reason: 'fake prompt refusal',
          request,
          response,
        },
      };
    }
    const response = this.respond(request.id, { kind: 'accepted' });
    setTimeout(() => {
      this.frame([
        { kind: 'text_delta', text: 'done', messageId: `message-${request.id}` },
        { kind: 'turn_ended', outcome: { kind: 'completed' } },
      ]);
    }, 0);
    return {
      landed: 'prompted',
      inputId,
      result: { kind: 'accepted', seq: request.seq, requestId: request.id, request, response },
    };
  }

  async abort(): Promise<ControlOutcome> {
    const request = this.request('abort-1', 'toRuntime', { kind: 'abort' });
    const response = this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.disposeEmitter?.();
  }

  /** The native CLI process dies while the session sits warm. */
  emitExited(): void {
    this.respond('exit-1', { kind: 'exited', code: 1 });
  }

  /** A native teardown may emit a final frame from inside dispose(). */
  emitDisposeFrame(): void {
    this.frame([{ kind: 'text_delta', text: 'dispose-final', messageId: 'message-dispose-final' }]);
  }

  private request(id: string, direction: 'toRuntime' | 'toApp', body: RequestBody): RequestRecord {
    const seq = this.nextSeq++;
    const record: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'request',
      id,
      direction,
      body,
    };
    return this.emit(record);
  }

  private responseRecord(requestId: string, body: ResponseRecord['body']): ResponseRecord {
    const seq = this.nextSeq++;
    return {
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'response',
      requestId,
      body,
    };
  }

  private respond(requestId: string, body: ResponseRecord['body']): ResponseRecord {
    return this.emit(this.responseRecord(requestId, body));
  }

  private frame(events: Frame['body']['events']): Frame {
    const seq = this.nextSeq++;
    const record: Frame = {
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'frame',
      body: { type: 'fake/frame', native: { fake: true }, events },
    };
    return this.emit(record);
  }

  private emit<T extends RawEvent>(record: T): T {
    this.log.push(record);
    this.observer?.(record);
    return record;
  }
}

function createHarness(
  appendImpl?: (input: StreamAppendRequest) => Promise<StreamAppendResponse>,
  nativeId = 'agy-native-1',
  initialGlobalSeq = 0,
) {
  const session = new FakeOarSession(nativeId);
  const openedOptions: SessionOptions[] = [];
  const client: OarRuntimeClient = {
    probeInstallation: async () => INSTALLATION,
    openSession: async (_installation, options) => {
      openedOptions.push(options);
      return session;
    },
  };
  const appends: StreamAppendRequest[] = [];
  const statuses: MachineOarSessionStatusBody[] = [];
  let lastGlobalSeq = initialGlobalSeq;
  const append = vi.fn((input: StreamAppendRequest) => {
    appends.push(input);
    if (appendImpl) return appendImpl(input);
    // The server assigns a per-session 1-based globalSeq; mirror it so lifecycle acks advance.
    lastGlobalSeq += input.records.length;
    return Promise.resolve({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      accepted: input.records.length,
      duplicates: 0,
      lastGlobalSeq,
    });
  });
  const reportStatus = vi.fn((input: MachineOarSessionStatusBody) => {
    statuses.push(input);
    return Promise.resolve();
  });
  return { session, client, openedOptions, appends, statuses, append, reportStatus };
}

function adapterOptions(harness: ReturnType<typeof createHarness>) {
  return {
    createClient: () => harness.client,
    append: harness.append,
    reportStatus: harness.reportStatus,
    retryBaseMs: 0,
    retryMaxMs: 0,
    sleep: async () => {},
  };
}

function appendedRecords(harness: ReturnType<typeof createHarness>) {
  return harness.appends.flatMap((input) => input.records);
}

describe('OAR worker stream mapping', () => {
  test('maps runtime frame readings into semantic stream record parts', () => {
    const frame: Frame = {
      sessionId: 'agy-native-1',
      agentPath: ['root'],
      seq: 7,
      receivedAt: 1_007,
      kind: 'frame',
      body: {
        type: 'fake/frame',
        native: { fake: true },
        events: [
          { kind: 'user_message', input: 'Inspect', evidence: 'acknowledged' },
          { kind: 'text_delta', text: 'hello', messageId: 'message-1' },
          { kind: 'reasoning', content: { kind: 'text', text: 'thinking' } },
          { kind: 'tool_call_started', callId: 'call-1', tool: 'shell', input: 'ls' },
          { kind: 'tool_call_ended', callId: 'call-1', result: 'ok', exitCode: 0 },
          { kind: 'usage', usage: { tokens: { input: 3, output: 2 } } },
          { kind: 'turn_ended', outcome: { kind: 'completed' } },
        ],
      },
    };

    const mapped = mapOarRawEvent(frame);
    expect(mapped.map((part) => part.kind)).toEqual([
      'user',
      'assistant',
      'thinking',
      'tool',
      'tool',
      'usage',
      'lifecycle',
    ]);
    expect(mapped.every((part) => part.at === 1_007)).toBe(true);
    expect(mapped[1]).toMatchObject({
      payload: { text: 'hello', messageId: 'message-1', sourceSeq: 7, agentPath: ['root'] },
    });
    expect(mapped[3]).toMatchObject({
      payload: { stage: 'started', callId: 'call-1', tool: 'shell', input: 'ls' },
    });
    expect(mapped[6]).toMatchObject({ payload: { event: 'turn_ended', outcome: 'completed' } });
  });

  test('classifies runtime-to-app requests as questions or approvals and keeps unknown frames raw', () => {
    const base = {
      sessionId: 'agy-native-1',
      agentPath: [],
      seq: 2,
      receivedAt: 1_002,
    };
    const question: RequestRecord = {
      ...base,
      kind: 'request',
      id: 'question-1',
      direction: 'toApp',
      body: { kind: 'native', type: 'elicitation/create', native: { message: 'Which file?' } },
    };
    const approval: RequestRecord = {
      ...base,
      seq: 3,
      receivedAt: 1_003,
      kind: 'request',
      id: 'approval-1',
      direction: 'toApp',
      body: {
        kind: 'native',
        type: 'session/request_permission',
        native: { toolCall: { title: 'Run ls' } },
      },
    };
    const unknownFrame: Frame = {
      ...base,
      seq: 4,
      receivedAt: 1_004,
      kind: 'frame',
      body: { type: 'vendor/unknown', native: { opaque: true }, events: [] },
    };

    expect(mapOarRawEvent(question)[0]).toMatchObject({
      kind: 'question',
      payload: { requestId: 'question-1', type: 'elicitation/create', text: 'Which file?' },
    });
    expect(mapOarRawEvent(approval)[0]).toMatchObject({
      kind: 'approval',
      payload: { requestId: 'approval-1', type: 'session/request_permission', text: 'Run ls' },
    });
    expect(mapOarRawEvent(unknownFrame)[0]).toMatchObject({
      kind: 'raw',
      payload: { frameType: 'vendor/unknown', native: { opaque: true } },
    });
  });
});

describe('credential-free MCP scaffold', () => {
  test('builds stdio entries without env, headers, or credential-shaped argv', () => {
    const servers = buildCredentialFreeMcpServers([
      {
        name: 'hosttools',
        command: '/opt/cairn/cairn-runner',
        args: ['mcp-bridge', '--session', 'session-1'],
      },
    ]);
    expect(servers).toEqual([
      {
        name: 'hosttools',
        command: '/opt/cairn/cairn-runner',
        args: ['mcp-bridge', '--session', 'session-1'],
      },
    ]);
    expect(servers[0]).not.toHaveProperty('env');
    expect(servers[0]).not.toHaveProperty('headers');
    expect(() =>
      buildCredentialFreeMcpServers([
        { name: 'hosttools', command: '/opt/cairn/cairn-runner', args: ['--token', 'secret'] },
      ]),
    ).toThrow(/credential/i);
    expect(() =>
      buildCredentialFreeMcpServers([
        {
          name: 'hosttools',
          command: '/opt/cairn/cairn-runner',
          env: { TOKEN: 'secret' },
        } as never,
      ]),
    ).toThrow(/credential-free/i);
  });
});

describe('OAR machine wire appendSystemPrompt', () => {
  test('machineStreamEventSchema preserves appendSystemPrompt on oar.worker events', () => {
    const parsed = machineStreamEventSchema.safeParse({
      type: 'oar.worker',
      sessionId: 'session-1',
      runtime: 'antigravity',
      prompt: 'Inspect the repository',
      cwd: '/tmp/project',
      runEpoch: 1,
      clientMessageId: 'client-1',
      appendSystemPrompt: 'PROJECT INSTRUCTIONS\n\nAlways run the focused test.',
    });

    expect(parsed.success).toBe(true);
    if (!parsed.success) return;
    expect(parsed.data).toMatchObject({
      type: 'oar.worker',
      appendSystemPrompt: 'PROJECT INSTRUCTIONS\n\nAlways run the focused test.',
    });
  });
});

describe('OAR worker adapter', () => {
  test('opens antigravity through the injected client, appends contiguous records, and reports active then completed', async () => {
    const harness = createHarness();
    const result = await runOarWorkerSession(DISPATCH, {
      ...adapterOptions(harness),
      mcpServers: [
        {
          name: 'hosttools',
          command: '/opt/cairn/cairn-runner',
          args: ['mcp-bridge', '--session', 'session-1'],
        },
      ],
    });

    expect(result).toMatchObject({
      status: 'completed',
      runtimeSessionId: 'agy-native-1',
      unackedRecords: [],
    });
    expect(harness.openedOptions).toHaveLength(1);
    expect(harness.openedOptions[0]).toMatchObject({
      cwd: '/tmp/project',
      mcpServers: [
        {
          name: 'hosttools',
          command: '/opt/cairn/cairn-runner',
          args: ['mcp-bridge', '--session', 'session-1'],
        },
      ],
    });
    for (const value of Object.values(harness.openedOptions[0]?.env ?? {})) {
      expect(value).toBeNull();
    }
    expect(harness.openedOptions[0]).not.toHaveProperty('launchArgs');
    expect(harness.session.cursors[0]).toEqual({ sessionId: 'agy-native-1', afterSeq: -1 });
    expect(harness.session.promptCalls).toEqual(['Inspect the repository']);
    expect(harness.session.disposed).toBe(true);
    expect(harness.statuses).toEqual([
      {
        sessionId: 'session-1',
        status: 'active',
        runEpoch: 1,
        runtimeSessionId: 'agy-native-1',
      },
      { sessionId: 'session-1', status: 'completed', runEpoch: 1 },
    ]);

    const records = appendedRecords(harness);
    expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index));
    expect(records.map((record) => record.kind)).toEqual([
      'lifecycle',
      'lifecycle',
      'user',
      'lifecycle',
      'assistant',
      'lifecycle',
    ]);
    expect(records[2]).toMatchObject({
      kind: 'user',
      payload: { input: 'Inspect the repository', control: 'prompt' },
    });
    for (const append of harness.appends) {
      expect(append.sessionId).toBe('session-1');
      expect(append.runEpoch).toBe(1);
      expect(append.records.length).toBeGreaterThan(0);
    }
  });

  test('forwards the dispatched appendSystemPrompt into openSession', async () => {
    const harness = createHarness();
    const result = await runOarWorkerSession(
      {
        ...DISPATCH,
        appendSystemPrompt: 'PROJECT INSTRUCTIONS\n\nAlways run the focused test.',
      },
      adapterOptions(harness),
    );

    expect(result.status).toBe('completed');
    expect(harness.openedOptions).toHaveLength(1);
    expect(harness.openedOptions[0]).toMatchObject({
      cwd: '/tmp/project',
      appendSystemPrompt: 'PROJECT INSTRUCTIONS\n\nAlways run the focused test.',
    });
    expect(harness.openedOptions[0]).not.toHaveProperty('systemPrompt');
    expect(harness.session.promptCalls).toEqual(['Inspect the repository']);
  });

  test('falls back without appendSystemPrompt and records the drop when the runtime refuses it', async () => {
    const harness = createHarness();
    const attempts: SessionOptions[] = [];
    const openSession = harness.client.openSession;
    harness.client.openSession = async (installation, options) => {
      attempts.push(options);
      if (options.appendSystemPrompt !== undefined) {
        throw new UnsupportedOptionError(
          'appendSystemPrompt',
          'antigravity server lacks append support',
        );
      }
      return openSession(installation, options);
    };

    const result = await runOarWorkerSession(
      { ...DISPATCH, appendSystemPrompt: 'PROJECT INSTRUCTIONS' },
      adapterOptions(harness),
    );

    expect(result.status).toBe('completed');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toMatchObject({ appendSystemPrompt: 'PROJECT INSTRUCTIONS' });
    expect(attempts[1]).not.toHaveProperty('appendSystemPrompt');
    expect(attempts[1]).toMatchObject({ cwd: '/tmp/project' });
    expect(harness.session.promptCalls).toEqual([
      '<system_instructions>\nPROJECT INSTRUCTIONS\n</system_instructions>\n\nInspect the repository',
    ]);

    const drop = appendedRecords(harness).find(
      (record) =>
        record.kind === 'lifecycle' &&
        (record.payload as { event?: unknown }).event === 'append_system_prompt_unsupported',
    );
    expect(drop).toMatchObject({
      kind: 'lifecycle',
      payload: {
        event: 'append_system_prompt_unsupported',
        option: 'appendSystemPrompt',
        reason: 'antigravity server lacks append support',
      },
    });
  });

  test('buffers the same unacked batch across a transient append failure and retries it in order', async () => {
    let calls = 0;
    const harness = createHarness(async (input) => {
      calls += 1;
      if (calls === 1) throw new MachineApiError(500, 'temporary machine failure');
      return {
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
      };
    });

    const result = await runOarWorkerSession(DISPATCH, adapterOptions(harness));
    expect(result.status).toBe('completed');
    expect(calls).toBeGreaterThan(1);
    expect(harness.appends[0]).toEqual(harness.appends[1]);
    expect(result.unackedRecords).toEqual([]);
    const acceptedRecords = harness.appends.slice(1).flatMap((input) => input.records);
    expect(acceptedRecords.map((record) => record.oarSeq)).toEqual(
      acceptedRecords.map((_, index) => index),
    );
  });

  test('retries a transient status report failure and delivers active then completed after flushed appends', async () => {
    const harness = createHarness();
    let transientThrown = false;
    const appendCountsAtStatus: number[] = [];
    harness.reportStatus.mockImplementation((input) => {
      if (!transientThrown && input.status === 'active') {
        transientThrown = true;
        return Promise.reject(new TypeError('fetch failed'));
      }
      harness.statuses.push(input);
      appendCountsAtStatus.push(appendedRecords(harness).length);
      return Promise.resolve();
    });

    const result = await runOarWorkerSession(DISPATCH, adapterOptions(harness));
    expect(result.status).toBe('completed');
    expect(harness.reportStatus).toHaveBeenCalledTimes(3);
    expect(harness.statuses.map((status) => status.status)).toEqual(['active', 'completed']);
    expect(appendCountsAtStatus[0]).toBeGreaterThan(0);
    expect(appendCountsAtStatus[1]).toBe(appendedRecords(harness).length);
  });

  test('a 409 sequence conflict is terminal: it does not prompt, drop, reorder, or retry the unacked head', async () => {
    const harness = createHarness(async () => {
      throw new MachineApiError(409, 'stream_sequence_gap');
    });

    const result = await runOarWorkerSession(DISPATCH, adapterOptions(harness));
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/409|sequence/i);
    expect(harness.append).toHaveBeenCalledTimes(1);
    expect(harness.session.promptCalls).toEqual([]);
    expect(result.unackedRecords).toEqual(harness.appends[0]?.records ?? []);
    expect(result.unackedRecords.map((record) => record.oarSeq)).toEqual([0, 1]);
    expect(harness.statuses.at(-1)).toEqual({
      sessionId: 'session-1',
      status: 'failed',
      runEpoch: 1,
    });
  });

  test('reports failed when the antigravity installation cannot open a session', async () => {
    const harness = createHarness();
    harness.client.probeInstallation = async () => ({ kind: 'not_found' });

    const result = await runOarWorkerSession(DISPATCH, adapterOptions(harness));
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/not installed|not_found|unavailable/i);
    expect(harness.openedOptions).toEqual([]);
    expect(harness.append).toHaveBeenCalledTimes(1);
    expect(harness.statuses).toEqual([{ sessionId: 'session-1', status: 'failed', runEpoch: 1 }]);
  });

  test('a rejected prompt becomes an error record and a failed terminal status', async () => {
    const harness = createHarness();
    harness.session.promptBehavior = 'reject';

    const result = await runOarWorkerSession(DISPATCH, adapterOptions(harness));
    expect(result.status).toBe('failed');
    expect(result.error).toMatch(/fake prompt refusal/);
    expect(appendedRecords(harness).some((record) => record.kind === 'error')).toBe(true);
    expect(harness.statuses.at(-1)).toEqual({
      sessionId: 'session-1',
      status: 'failed',
      runEpoch: 1,
    });
  });
});

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: WorkerLifecycleClock = {
    now: () => now,
    setTimer(delayMs, callback) {
      const id = nextId++;
      timers.set(id, { at: now + delayMs, callback });
      return {
        cancel() {
          timers.delete(id);
        },
      };
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of [...timers]) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.callback();
        }
      }
    },
  };
}

describe('OAR worker input delivery confirmation (b03)', () => {
  test('rejected delivery does not strand later queued inputs and writes confirmation records', async () => {
    const harness = createHarness();
    const delivered: string[] = [];
    const session = harness.session as unknown as {
      deliver: (input: string, options?: DeliverOptions) => Promise<DeliverResult>;
    };
    session.deliver = async (input: string, options?: DeliverOptions): Promise<DeliverResult> => {
      delivered.push(input);
      const inputId = options?.inputId ?? `in-${delivered.length}`;
      if (input === 'first') {
        return {
          landed: 'rejected',
          inputId,
          code: 'turn_ended',
          reason: 'turn ended',
          result: {
            kind: 'rejected',
            seq: 0,
            requestId: 'r1',
            code: 'turn_ended',
            reason: 'turn ended',
            request: {},
            response: {},
          },
        } as unknown as DeliverResult;
      }
      // accept and complete the turn so the run finishes
      (harness.session as any).frame([
        { kind: 'text_delta', text: `ok:${input}`, messageId: `m-${input}` },
        { kind: 'turn_ended', outcome: { kind: 'completed' } },
      ]);
      return {
        landed: 'prompted',
        inputId,
        result: {
          kind: 'accepted',
          seq: 0,
          requestId: 'r2',
          request: {} as any,
          response: {} as any,
        } as any,
      };
    };

    // prevent the initial prompt from auto-completing so we can feed inputs
    (harness.session as any).prompt = async (input: string) => {
      harness.session.promptCalls.push(input);
      return {
        kind: 'accepted',
        seq: 0,
        requestId: 'p1',
        request: {} as any,
        response: {} as any,
      } as any;
    };

    const queue = {
      items: [
        { text: 'first', clientMessageId: 'cm-1' },
        { text: 'second', clientMessageId: 'cm-2' },
      ] as Array<{ text: string; clientMessageId?: string }>,
      closed: false,
      waiters: [] as Array<(v: any) => void>,
      push(input: any) {
        const w = this.waiters.shift();
        if (w) w(input);
        else this.items.push(input);
      },
      next() {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve(item);
        if (this.closed) return Promise.resolve(null);
        return new Promise((resolve) => this.waiters.push(resolve));
      },
      close() {
        this.closed = true;
        for (const w of this.waiters.splice(0)) w(null);
      },
    };

    const resultPromise = runOarWorkerSession(DISPATCH, {
      ...adapterOptions(harness),
      inputs: queue as any,
    });

    // give the forwarder a moment to process, then close queue and complete
    await new Promise((r) => setTimeout(r, 50));
    // the second deliver triggered a turn_ended completion; close queue
    queue.close();

    const result = await resultPromise;
    expect(delivered).toEqual(['first', 'second']);
    const records = appendedRecords(harness);
    const confirmations = records.filter(
      (r) =>
        r.kind === 'lifecycle' &&
        typeof r.payload === 'object' &&
        r.payload !== null &&
        (r.payload as any).event === 'input_delivery',
    );
    expect(confirmations.map((r) => (r.payload as any).outcome)).toEqual(['rejected', 'landed']);
    expect(confirmations.map((r) => (r.payload as any).clientMessageId)).toEqual(['cm-1', 'cm-2']);
    // rejection must not fail the whole session
    expect(result.status).toBe('completed');
  });
});

describe('OAR worker host-tools bridge', () => {
  test('open receives a credential-free stdio mcpServers entry for the host-tools bridge', async () => {
    const directory = makeTestTempDir('oar-worker-bridge-');
    try {
      const harness = createHarness();
      const tools: HostToolDefinition[] = [
        {
          name: 'probe_echo',
          description: 'Echo probe text',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          invoke: (arguments_) => `echo:${String(arguments_.text)}`,
        },
      ];

      const factoryInputs: unknown[] = [];
      const result = await runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        hostToolsBridge: {
          directory,
          runnerCommand: '/opt/cairn/cairn-runner',
          createTools: (input) => {
            factoryInputs.push(input);
            return tools;
          },
        },
      });

      expect(result.status).toBe('completed');
      expect(factoryInputs).toEqual([DISPATCH]);
      expect(harness.openedOptions).toHaveLength(1);
      const opened = harness.openedOptions[0];
      if (opened === undefined) throw new Error('the adapter never opened a session');
      const servers = opened.mcpServers ?? [];
      expect(servers).toHaveLength(1);
      const [server] = servers;
      if (server === undefined || !('command' in server)) {
        throw new Error('expected a stdio MCP server on open');
      }
      expect(server).toMatchObject({
        name: 'cairn',
        command: '/opt/cairn/cairn-runner',
      });
      const args = [...(server.args ?? [])];
      expect(args.slice(0, 2)).toEqual(['mcp-bridge', '--socket']);
      const socketPath = args[2];
      expect(socketPath).toBeDefined();
      if (socketPath === undefined) throw new Error('expected a host-tools socket path');
      expect(isAbsolute(socketPath)).toBe(true);

      // No credential channel is exposed in the runtime-visible config.
      expect(server).not.toHaveProperty('env');
      expect(server).not.toHaveProperty('headers');
      expect(server).not.toHaveProperty('url');
      expect(server).not.toHaveProperty('type');
      const serialized = JSON.stringify(server);
      for (const leaked of [
        /Bearer\s/i,
        /sk-[A-Za-z0-9]/i,
        /\btoken\b/i,
        /\bsecret\b/i,
        /\bapi[_-]?key\b/i,
        /authorization/i,
      ]) {
        expect(serialized).not.toMatch(leaked);
      }

      // The runner-private socket is torn down once the session ends.
      expect(existsSync(socketPath)).toBe(false);
    } finally {
      releaseTestTempDir(directory);
    }
  });

  test('an async createTools factory mounts its tools instead of failing the worker', async () => {
    const directory = makeTestTempDir('oar-worker-bridge-async-');
    try {
      const harness = createHarness();
      const result = await runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        hostToolsBridge: {
          directory,
          runnerCommand: '/opt/cairn/cairn-runner',
          createTools: async () => [
            {
              name: 'probe_echo',
              description: 'Echo probe text',
              inputSchema: { type: 'object', properties: {} },
              invoke: () => 'echo',
            },
          ],
        },
      });
      expect(result.status).toBe('completed');
    } finally {
      releaseTestTempDir(directory);
    }
  });
});

function streamPart(at: number): OarStreamRecordPart {
  return { at, kind: 'assistant', payload: { text: `tick-${at}` } };
}

describe('OAR worker lifecycle integration', () => {
  test('restart re-entry from persisted disposed state adopts the dispatched epoch, preserves the native id, and never reuses acked seqs', async () => {
    const fake = createFakeClock();
    // A stale pre-restart handle: its id must lose to the persisted native id.
    const stale = new FakeOarSession('agy-native-stale');
    const reopened: FakeOarSession[] = [];
    // Durable state captured before the daemon stopped: epoch 2 had oarSeq 0..3 and
    // globalSeq 1..10 acked, so oarSeq 4 is the next free slot.
    const persistedState = {
      sessionId: 'session-1',
      nativeSessionId: 'agy-native-1',
      runEpoch: 2,
      lastAckedGlobalSeq: 10,
      nextOarSeq: 4,
    };

    const lifecycle = createOarWorkerLifecycle(stale, {
      sessionId: 'session-1',
      clock: fake.clock,
      initialState: 'disposed',
      persistedState,
      // The server dispatched epoch 3; the Runner adopts it and starts its oarSeq at zero.
      initialEpoch: 3,
      initialNextOarSeq: 0,
      reopenSession: (nativeSessionId) => {
        expect(nativeSessionId).toBe('agy-native-1');
        const next = new FakeOarSession(nativeSessionId);
        reopened.push(next);
        return next;
      },
    });

    // The dispatched epoch wins over the persisted one; id and watermark are restored.
    expect(lifecycle.phase).toBe('disposed');
    expect(lifecycle.runEpoch).toBe(3);
    expect(lifecycle.nativeSessionId).toBe('agy-native-1');
    expect(lifecycle.lastAckedGlobalSeq).toBe(10);
    expect(lifecycle.unackedBuffer).toEqual([]);

    const resumed = await lifecycle.resume();
    // Resume keeps the adopted epoch (it never bumps) and the native session id.
    expect(resumed.runEpoch).toBe(3);
    expect(resumed.nativeSessionId).toBe('agy-native-1');
    expect(resumed.replayed).toEqual([]);
    expect(reopened.map((session) => session.id)).toEqual(['agy-native-1']);

    // oarSeq is contiguous inside the new epoch while globalSeq continues past the acked
    // watermark, so no record restarts at 1 or collides with an acked (epoch, oarSeq) key.
    const assigned = lifecycle.enqueue([streamPart(1), streamPart(2), streamPart(3)]);
    expect(assigned.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [3, 0, 11],
      [3, 1, 12],
      [3, 2, 13],
    ]);
    expect(assigned.map((record) => record.oarSeq)).toEqual([0, 1, 2]);
    for (const record of assigned) {
      expect(record.globalSeq).toBeGreaterThan(persistedState.lastAckedGlobalSeq);
      expect(record.runEpoch).not.toBe(persistedState.runEpoch);
    }
  });

  test('same-epoch re-entry from a durable snapshot continues oarSeq from nextOarSeq instead of colliding', async () => {
    // A daemon restart that re-enters an active epoch must resume the epoch-local counter;
    // restarting at 0 would collide with the already-acked 0..3 (or force a sequence gap).
    const persistedState = {
      sessionId: 'session-1',
      nativeSessionId: 'agy-native-1',
      runEpoch: 2,
      lastAckedGlobalSeq: 10,
      nextOarSeq: 4,
    };
    const lifecycle = createOarWorkerLifecycle(new FakeOarSession('agy-native-1'), {
      sessionId: 'session-1',
      clock: createFakeClock().clock,
      initialState: 'active',
      persistedState,
    });

    expect(lifecycle.runEpoch).toBe(2);
    expect(lifecycle.nativeSessionId).toBe('agy-native-1');
    const assigned = lifecycle.enqueue([streamPart(1)]);
    expect(assigned.map((record) => [record.runEpoch, record.oarSeq, record.globalSeq])).toEqual([
      [2, 4, 11],
    ]);
  });

  test('warm_idle -> dispose -> resume keeps the epoch while preserving the native session id', async () => {
    const fake = createFakeClock();
    const session = new FakeOarSession();
    const cleanup = vi.fn();
    const reopened: FakeOarSession[] = [];

    const lifecycle = createOarWorkerLifecycle(session, {
      sessionId: 'session-1',
      keepaliveTtlMs: 1_000,
      clock: fake.clock,
      cleanupDescendants: cleanup,
      reopenSession: (nativeSessionId) => {
        expect(nativeSessionId).toBe('agy-native-1');
        const next = new FakeOarSession();
        reopened.push(next);
        return next;
      },
    });

    expect(lifecycle.phase).toBe('active');
    expect(lifecycle.runEpoch).toBe(1);

    lifecycle.enterWarmIdle();
    expect(lifecycle.phase).toBe('warm_idle');

    fake.advance(1_000);
    expect(lifecycle.phase).toBe('disposed');
    await lifecycle.whenSettled();
    expect(session.disposed).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(cleanup).toHaveBeenCalledWith('agy-native-1');

    const resumed = await lifecycle.resume();
    expect(resumed).toMatchObject({ runEpoch: 1, nativeSessionId: 'agy-native-1' });
    expect(lifecycle.phase).toBe('active');
    expect(reopened).toHaveLength(1);
    expect(reopened[0]?.disposed).toBe(false);

    // A second resume still keeps the id and the server-owned epoch.
    await lifecycle.drain();
    expect(reopened[0]?.disposed).toBe(true);
    expect(cleanup).toHaveBeenCalledTimes(2);

    const resumedAgain = await lifecycle.resume();
    expect(resumedAgain).toMatchObject({ runEpoch: 1, nativeSessionId: 'agy-native-1' });
    expect(reopened).toHaveLength(2);
    expect(lifecycle.phase).toBe('active');
  });
});

describe('OAR worker session lifecycle wiring', () => {
  test('same-epoch re-entry seeds the pump from persisted nextOarSeq', async () => {
    let cursor = 3;
    let lastGlobalSeq = 10;
    const harness = createHarness(async (input) => {
      for (const record of input.records) {
        if (record.oarSeq <= cursor) {
          throw new MachineApiError(409, 'stream_sequence_conflict');
        }
        if (record.oarSeq !== cursor + 1) {
          throw new MachineApiError(409, 'stream_sequence_gap');
        }
        cursor = record.oarSeq;
        lastGlobalSeq += 1;
      }
      return {
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        accepted: input.records.length,
        duplicates: 0,
        lastGlobalSeq,
      };
    });
    const persistedState: WorkerPersistedState = {
      sessionId: 'session-1',
      nativeSessionId: 'agy-native-1',
      runEpoch: 2,
      lastAckedGlobalSeq: 10,
      nextOarSeq: 4,
      phase: 'active',
    };

    const result = await runOarWorkerSession(
      { ...DISPATCH, runEpoch: 2 },
      {
        ...adapterOptions(harness),
        lifecycle: {
          clock: createFakeClock().clock,
          persistedState,
        },
      },
    );

    expect(result.status).toBe('completed');
    const records = appendedRecords(harness);
    expect(records[0]?.oarSeq).toBe(4);
    expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index + 4));
    for (const append of harness.appends) expect(append.runEpoch).toBe(2);
  });

  test('runs the production session through active -> warm_idle -> disposed and persists acked snapshots', async () => {
    const fake = createFakeClock();
    const harness = createHarness();
    const snapshots: WorkerPersistedState[] = [];
    const transitions: string[] = [];

    const result = await runOarWorkerSession(DISPATCH, {
      ...adapterOptions(harness),
      lifecycle: {
        keepaliveTtlMs: 1_000,
        clock: fake.clock,
        persist: (state) => snapshots.push(state),
        onTransition: (transition) => transitions.push(`${transition.from}->${transition.to}`),
      },
    });

    expect(result).toMatchObject({
      status: 'completed',
      runtimeSessionId: 'agy-native-1',
      unackedRecords: [],
    });
    const records = appendedRecords(harness);
    expect(records.length).toBeGreaterThan(0);
    // The epoch comes from the lifecycle the session is bound to, not a bypassed constant.
    for (const append of harness.appends) expect(append.runEpoch).toBe(1);

    // ack() persisted the durable high-water mark while the worker was still active.
    const active = snapshots.filter((state) => state.phase === 'active');
    expect(active.at(-1)).toMatchObject({
      sessionId: 'session-1',
      nativeSessionId: 'agy-native-1',
      runEpoch: 1,
      lastAckedGlobalSeq: records.length,
      nextOarSeq: records.length,
    });
    // Disposal settled and persisted a clean disposed snapshot, so a restart replays nothing.
    expect(snapshots.at(-1)).toMatchObject({
      phase: 'disposed',
      cleanupPending: false,
      lastAckedGlobalSeq: records.length,
    });
    expect(transitions).toEqual(['active->warm_idle', 'warm_idle->disposed']);
    expect(harness.session.disposed).toBe(true);
  });

  test('a finished run leaves no spool behind even when the server rejected its records', async () => {
    const harness = createHarness(async () => {
      throw new MachineApiError(409, 'stream_sequence_conflict');
    });
    const discards: string[] = [];

    const result = await runOarWorkerSession(DISPATCH, {
      ...adapterOptions(harness),
      lifecycle: {
        clock: createFakeClock().clock,
        unackedSpoolFor: (sessionId) => ({
          append: () => {},
          trim: () => {},
          discard: () => discards.push(sessionId),
        }),
      },
    });

    expect(result.status).toBe('failed');
    expect(result.unackedRecords.length).toBeGreaterThan(0);
    expect(discards).toEqual([DISPATCH.sessionId]);
  });

  test('re-enters a persisted disposed worker at the dispatched epoch by reopening the native session', async () => {
    // The cold bootstrap session gets a different id; re-entry must reopen the persisted id.
    const harness = createHarness(undefined, 'agy-native-cold', 10);
    const reopened: FakeOarSession[] = [];
    const snapshots: WorkerPersistedState[] = [];
    const persistedState: WorkerPersistedState = {
      sessionId: 'session-1',
      nativeSessionId: 'agy-native-1',
      runEpoch: 2,
      lastAckedGlobalSeq: 10,
      nextOarSeq: 4,
      phase: 'disposed',
    };

    // The server dispatched epoch 3 after the persisted epoch 2; the Runner only adopts it.
    const result = await runOarWorkerSession(
      { ...DISPATCH, runEpoch: 3 },
      {
        ...adapterOptions(harness),
        lifecycle: {
          clock: createFakeClock().clock,
          persistedState,
          persist: (state) => snapshots.push(state),
          reopenSession: (nativeSessionId) => {
            expect(nativeSessionId).toBe('agy-native-1');
            const next = new FakeOarSession(nativeSessionId);
            reopened.push(next);
            return next;
          },
        },
      },
    );

    expect(result).toMatchObject({
      status: 'completed',
      runtimeSessionId: 'agy-native-1',
      unackedRecords: [],
    });
    expect(reopened).toHaveLength(1);
    // Re-entry adopted the dispatched epoch and streamed the reopened session there.
    for (const append of harness.appends) expect(append.runEpoch).toBe(3);
    expect(reopened[0]?.promptCalls).toEqual(['Inspect the repository']);
    // Direct resume skips opening a throwaway cold session; the resumed one is disposed at settle.
    expect(harness.session.disposed).toBe(false);
    expect(reopened[0]?.disposed).toBe(true);
    // resume() itself persisted an active epoch-3 snapshot before the run continued.
    const resumedSnapshot = snapshots.find(
      (state) => state.phase === 'active' && state.runEpoch === 3,
    );
    expect(resumedSnapshot).toMatchObject({
      lastAckedGlobalSeq: 10,
      nextOarSeq: 0,
    });
    expect(snapshots.at(-1)).toMatchObject({
      phase: 'disposed',
      runEpoch: 3,
      cleanupPending: false,
    });
  });

  test('reuses a warm-idle persisted worker without a cold start or an epoch bump', async () => {
    const harness = createHarness();
    const transitions: string[] = [];
    const persistedState: WorkerPersistedState = {
      sessionId: 'session-1',
      nativeSessionId: 'agy-native-1',
      runEpoch: 2,
      lastAckedGlobalSeq: 0,
      nextOarSeq: 0,
      phase: 'warm_idle',
    };

    const result = await runOarWorkerSession(
      { ...DISPATCH, runEpoch: 2 },
      {
        ...adapterOptions(harness),
        lifecycle: {
          keepaliveTtlMs: 1_000,
          clock: createFakeClock().clock,
          persistedState,
          onTransition: (transition) => transitions.push(`${transition.from}->${transition.to}`),
        },
      },
    );

    expect(result).toMatchObject({ status: 'completed', unackedRecords: [] });
    // A warm-idle follow-up transitions back to active in the same epoch, then settles disposed.
    expect(transitions).toEqual(['warm_idle->active', 'active->warm_idle', 'warm_idle->disposed']);
    const records = appendedRecords(harness);
    for (const append of harness.appends) expect(append.runEpoch).toBe(2);
    expect(records.map((record) => record.oarSeq)).toEqual(records.map((_, index) => index));
    expect(harness.session.disposed).toBe(true);
  });

  test('a final frame emitted during dispose is flushed before the event subscription is removed', async () => {
    const harness = createHarness();
    const snapshots: WorkerPersistedState[] = [];
    harness.session.disposeEmitter = () => harness.session.emitDisposeFrame();

    const result = await runOarWorkerSession(DISPATCH, {
      ...adapterOptions(harness),
      lifecycle: {
        clock: createFakeClock().clock,
        persist: (state) => snapshots.push(state),
      },
    });

    expect(result).toMatchObject({ status: 'completed', unackedRecords: [] });
    const records = appendedRecords(harness);
    const finalFrame = records.find(
      (record) =>
        record.kind === 'assistant' &&
        (record.payload as { text?: string }).text === 'dispose-final',
    );
    expect(finalFrame).toMatchObject({
      kind: 'assistant',
      payload: { text: 'dispose-final', messageId: 'message-dispose-final' },
    });
    expect(snapshots.at(-1)).toMatchObject({
      phase: 'disposed',
      nextOarSeq: records.length,
    });
  });

  describe('warm-idle follow-up', () => {
    async function until(predicate: () => boolean): Promise<void> {
      const deadline = Date.now() + 1_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('condition not met in time');
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }

    test('a follow-up inside the warm window continues the live session: same session, same epoch, no reopen', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const inputs = new OarWorkerInputQueue();
      const running = runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        inputs,
        lifecycle: { keepaliveTtlMs: 1_000, clock: fake.clock },
      });

      await until(() => harness.statuses.some((status) => status.status === 'warm_idle'));
      // Warm: the live session is still open, nothing has been disposed.
      expect(harness.session.disposed).toBe(false);
      inputs.push({ text: 'Now add tests', clientMessageId: 'client-follow-up' });
      await until(
        () => harness.statuses.filter((status) => status.status === 'warm_idle').length === 2,
      );
      expect(harness.session.promptCalls).toEqual(['Inspect the repository', 'Now add tests']);
      expect(harness.openedOptions).toHaveLength(1);
      expect(harness.session.disposed).toBe(false);

      fake.advance(1_000);
      const result = await running;

      expect(result).toMatchObject({ status: 'completed', runtimeSessionId: 'agy-native-1' });
      expect(harness.statuses.map((status) => status.status)).toEqual([
        'active',
        'completed',
        'warm_idle',
        'active',
        'completed',
        'warm_idle',
        'disposed',
      ]);
      for (const append of harness.appends) expect(append.runEpoch).toBe(1);
      const ownerRecords = appendedRecords(harness).filter(
        (record) => record.kind === 'user' && 'clientMessageId' in (record.payload as object),
      );
      expect(ownerRecords.map((record) => record.payload)).toEqual([
        { text: 'Now add tests', clientMessageId: 'client-follow-up' },
      ]);
      const warmInputId = harness.session.deliverCalls.find(
        (call) => call.input === 'Now add tests',
      )?.inputId;
      expect(warmInputId).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
      );
      expect(warmInputId).not.toBe('client-follow-up');
      expect(
        appendedRecords(harness).filter(
          (record) =>
            record.kind === 'lifecycle' &&
            (record.payload as { event?: unknown }).event === 'input_delivery',
        ),
      ).toMatchObject([
        {
          kind: 'lifecycle',
          payload: {
            event: 'input_delivery',
            clientMessageId: 'client-follow-up',
            outcome: 'landed',
          },
        },
      ]);
      expect(harness.session.disposed).toBe(true);
    });

    test('a refused warm follow-up leaves the user echo visible but writes no delivery confirmation', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const inputs = new OarWorkerInputQueue();
      const running = runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        inputs,
        lifecycle: { keepaliveTtlMs: 1_000, clock: fake.clock },
      });

      await until(() => harness.statuses.some((status) => status.status === 'warm_idle'));
      harness.session.promptBehavior = 'reject';
      inputs.push({ text: 'Now add tests', clientMessageId: 'client-follow-up' });
      const result = await running;

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/fake prompt refusal/);
      const records = appendedRecords(harness);
      expect(
        records.filter(
          (record) =>
            record.kind === 'user' &&
            (record.payload as { clientMessageId?: unknown }).clientMessageId ===
              'client-follow-up',
        ),
      ).toHaveLength(1);
      expect(
        records.filter(
          (record) =>
            record.kind === 'lifecycle' &&
            (record.payload as { event?: unknown }).event === 'input_delivery' &&
            (record.payload as { clientMessageId?: unknown }).clientMessageId ===
              'client-follow-up',
        ),
      ).toMatchObject([{ payload: { outcome: 'rejected' } }]);
    });

    test('a warm follow-up delivery losing to terminal settles without delivery confirmation', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const inputs = new OarWorkerInputQueue();
      const control = new OarWorkerControl();
      const running = runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        inputs,
        control,
        lifecycle: { keepaliveTtlMs: 1_000, clock: fake.clock },
      });

      await until(() => harness.statuses.some((status) => status.status === 'warm_idle'));
      harness.session.deliver = async (inputText, deliverOptions) => {
        harness.session.deliverCalls.push({ input: inputText, inputId: deliverOptions?.inputId });
        return new Promise<never>(() => {});
      };
      inputs.push({ text: 'Now add tests', clientMessageId: 'client-follow-up' });
      await until(() => harness.session.deliverCalls.length === 1);
      void control.dispose();

      const outcome = await Promise.race([
        running.then(() => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('still-running'), 500)),
      ]);
      expect(outcome).toBe('settled');
      expect(
        appendedRecords(harness).some(
          (record) =>
            record.kind === 'lifecycle' &&
            (record.payload as { event?: unknown }).event === 'input_delivery' &&
            (record.payload as { clientMessageId?: unknown }).clientMessageId ===
              'client-follow-up',
        ),
      ).toBe(false);
    });

    test('a throwing warm follow-up delivery writes no delivery confirmation', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const inputs = new OarWorkerInputQueue();
      const running = runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        inputs,
        lifecycle: { keepaliveTtlMs: 1_000, clock: fake.clock },
      });

      await until(() => harness.statuses.some((status) => status.status === 'warm_idle'));
      harness.session.deliver = async () => {
        throw new Error('warm deliver exploded');
      };
      inputs.push({ text: 'Now add tests', clientMessageId: 'client-follow-up' });
      const result = await running;

      expect(result.status).toBe('failed');
      expect(result.error).toMatch(/warm deliver exploded/);
      const records = appendedRecords(harness);
      expect(
        records.filter(
          (record) =>
            record.kind === 'user' &&
            (record.payload as { clientMessageId?: unknown }).clientMessageId ===
              'client-follow-up',
        ),
      ).toHaveLength(1);
      expect(
        records.some(
          (record) =>
            record.kind === 'lifecycle' &&
            (record.payload as { event?: unknown }).event === 'input_delivery' &&
            (record.payload as { clientMessageId?: unknown }).clientMessageId ===
              'client-follow-up',
        ),
      ).toBe(false);
    });

    test('terminal stream records become durable before each warm completion', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const inputs = new OarWorkerInputQueue();
      const calls: string[] = [];
      let receiptCount = 0;
      const running = runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        append: (input) => {
          calls.push(
            `append:${input.records
              .map((record) =>
                record.kind === 'tool' &&
                typeof record.payload === 'object' &&
                record.payload !== null &&
                (record.payload as { type?: unknown }).type === 'git_receipt'
                  ? 'receipt'
                  : record.kind,
              )
              .join(',')}`,
          );
          return harness.append(input);
        },
        reportStatus: (input) => {
          calls.push(`status:${input.status}`);
          return harness.reportStatus(input);
        },
        terminalStreamRecords: () => {
          receiptCount += 1;
          return [
            {
              at: 2_000 + receiptCount,
              kind: 'tool' as const,
              payload: { type: 'git_receipt', output: { receipt: receiptCount } },
            },
          ];
        },
        inputs,
        lifecycle: { keepaliveTtlMs: 1_000, clock: fake.clock },
      });

      await until(() => harness.statuses.some((status) => status.status === 'warm_idle'));
      expect(receiptCount).toBe(1);
      const firstReceipt = calls.indexOf('append:receipt');
      const firstCompleted = calls.indexOf('status:completed');
      expect(firstReceipt).toBeGreaterThan(-1);
      expect(firstCompleted).toBeGreaterThan(firstReceipt);

      inputs.push({ text: 'Now add tests' });
      await until(
        () => harness.statuses.filter((status) => status.status === 'warm_idle').length === 2,
      );
      expect(receiptCount).toBe(2);
      const secondReceipt = calls.indexOf('append:receipt', firstReceipt + 1);
      const secondCompleted = calls.indexOf('status:completed', firstCompleted + 1);
      expect(secondReceipt).toBeGreaterThan(-1);
      expect(secondCompleted).toBeGreaterThan(secondReceipt);

      fake.advance(1_000);
      await running;
      expect(receiptCount).toBe(2);
    });

    test('draining the dispatcher releases a warm worker at once instead of waiting out the keepalive', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const dispatcher = new OarWorkerSessionDispatcher({
        append: harness.append,
        reportStatus: harness.reportStatus,
        runSession: (input, options) =>
          runOarWorkerSession(input, {
            ...adapterOptions(harness),
            ...options,
            lifecycle: { keepaliveTtlMs: 5 * 60_000, clock: fake.clock },
          }),
      });
      dispatcher.enqueue({ ...DISPATCH, type: 'oar.worker', runtime: 'antigravity' });
      await until(() => harness.statuses.some((status) => status.status === 'warm_idle'));
      // A warm worker is not in flight: a self-update must not wait for it.
      expect(dispatcher.inFlightCount).toBe(0);

      const drained = await Promise.race([
        dispatcher.dispose().then(() => 'drained'),
        new Promise((resolve) => setTimeout(() => resolve('stuck'), 500)),
      ]);
      expect(drained).toBe('drained');
      expect(harness.statuses.at(-1)?.status).toBe('disposed');
      expect(harness.session.disposed).toBe(true);
    });

    test('a turn that finishes after the dispatcher began draining settles instead of going warm', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const dispatcher = new OarWorkerSessionDispatcher({
        append: harness.append,
        reportStatus: harness.reportStatus,
        runSession: (input, options) =>
          runOarWorkerSession(input, {
            ...adapterOptions(harness),
            ...options,
            lifecycle: { keepaliveTtlMs: 5 * 60_000, clock: fake.clock },
          }),
      });
      dispatcher.enqueue({ ...DISPATCH, type: 'oar.worker', runtime: 'antigravity' });
      const drained = await Promise.race([
        dispatcher.dispose().then(() => 'drained'),
        new Promise((resolve) => setTimeout(() => resolve('stuck'), 500)),
      ]);
      expect(drained).toBe('drained');
      expect(harness.statuses.map((status) => status.status)).not.toContain('warm_idle');
      expect(harness.statuses.at(-1)?.status).toBe('completed');
    });

    test('the CLI process dying while warm ends the session as disposed without waiting for the keepalive', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const running = runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        inputs: new OarWorkerInputQueue(),
        lifecycle: { keepaliveTtlMs: 5 * 60_000, clock: fake.clock },
      });
      await until(() => harness.statuses.some((status) => status.status === 'warm_idle'));
      harness.session.emitExited();
      const outcome = await Promise.race([
        running.then(() => 'ended'),
        new Promise((resolve) => setTimeout(() => resolve('stuck'), 500)),
      ]);
      expect(outcome).toBe('ended');
      expect(harness.statuses.at(-1)?.status).toBe('disposed');
    });

    test('an input queued while the keepalive expires is not replayed into the disposed lifecycle', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      let releaseWarmReport: () => void = () => {};
      const warmReport = new Promise<void>((resolve) => {
        releaseWarmReport = resolve;
      });
      const inputs = new OarWorkerInputQueue();
      const running = runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        reportStatus: async (input) => {
          if (input.status === 'warm_idle') await warmReport;
          return harness.reportStatus(input);
        },
        inputs,
        lifecycle: { keepaliveTtlMs: 1_000, clock: fake.clock },
      });
      await until(() => harness.statuses.some((status) => status.status === 'completed'));
      inputs.push({ text: 'too late' });
      fake.advance(1_000);
      await until(() => harness.session.disposed);
      releaseWarmReport();
      const result = await running;
      expect(result.status).toBe('completed');
      expect(harness.statuses.map((status) => status.status)).not.toContain('failed');
    });

    test('the keepalive expiry closes the warm worker as disposed, not as a second completion', async () => {
      const fake = createFakeClock();
      const harness = createHarness();
      const running = runOarWorkerSession(DISPATCH, {
        ...adapterOptions(harness),
        inputs: new OarWorkerInputQueue(),
        lifecycle: { keepaliveTtlMs: 1_000, clock: fake.clock },
      });
      await until(() => harness.statuses.some((status) => status.status === 'warm_idle'));
      fake.advance(1_000);
      await running;
      expect(harness.statuses.map((status) => status.status)).toEqual([
        'active',
        'completed',
        'warm_idle',
        'disposed',
      ]);
      expect(harness.session.disposed).toBe(true);
    });
  });
});

describe('direct resume from disposed epoch cleanup ordering (#5828)', () => {
  test('runs pending cleanupDescendants strictly before reopenSession when cleanupPending is true (#5828)', async () => {
    const harness = createHarness();
    const events: string[] = [];
    let reopenedAlive = false;
    const result = await runOarWorkerSession(
      { ...DISPATCH, runEpoch: 2 },
      {
        ...adapterOptions(harness),
        lifecycle: {
          persistedState: {
            sessionId: DISPATCH.sessionId,
            nativeSessionId: 'nat-1',
            runEpoch: 1,
            nextOarSeq: 2,
            lastAckedGlobalSeq: 2,
            phase: 'disposed',
            cleanupPending: true,
          },
          cleanupDescendants: async (nativeId) => {
            events.push(`cleanupDescendants(${nativeId}) [reopenedAlive=${reopenedAlive}]`);
          },
          reopenSession: async (nativeId) => {
            events.push(`reopenSession(${nativeId})`);
            reopenedAlive = true;
            const session = new FakeOarSession(nativeId);
            const origDispose = session.dispose.bind(session);
            session.dispose = async () => {
              reopenedAlive = false;
              events.push(`session.dispose(${nativeId})`);
              await origDispose();
            };
            return session;
          },
        },
      },
    );
    expect(result.status).toBe('completed');
    expect(events[0]).toBe('cleanupDescendants(nat-1) [reopenedAlive=false]');
    expect(events[1]).toBe('reopenSession(nat-1)');
    expect(events.some((e) => e.includes('[reopenedAlive=true]'))).toBe(false);
  });

  test('skips pre-resume cleanupDescendants when persisted cleanupPending is false (#5828)', async () => {
    const harness = createHarness();
    const events: string[] = [];
    const result = await runOarWorkerSession(
      { ...DISPATCH, runEpoch: 2 },
      {
        ...adapterOptions(harness),
        lifecycle: {
          persistedState: {
            sessionId: DISPATCH.sessionId,
            nativeSessionId: 'nat-2',
            runEpoch: 1,
            nextOarSeq: 2,
            lastAckedGlobalSeq: 2,
            phase: 'disposed',
            cleanupPending: false,
          },
          cleanupDescendants: async (nativeId) => {
            events.push(`cleanupDescendants(${nativeId})`);
          },
          reopenSession: async (nativeId) => {
            events.push(`reopenSession(${nativeId})`);
            return new FakeOarSession(nativeId);
          },
        },
      },
    );
    expect(result.status).toBe('completed');
    expect(events[0]).toBe('reopenSession(nat-2)');
    expect(events.filter((e) => e === 'cleanupDescendants(nat-2)')).toHaveLength(1);
  });
});
