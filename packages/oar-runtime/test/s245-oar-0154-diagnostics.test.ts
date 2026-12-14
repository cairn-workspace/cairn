import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverOptions,
  DeliverResult,
  Frame,
  OpenStep,
  RawEvent,
  RequestBody,
  RequestRecord,
  ResponseRecord,
  SessionOptions,
} from '@botiverse/oar';
import type { McpStartupStatus, StallInfo } from '@botiverse/oar/observe';
import {
  harnessRuntimeSchema,
  OAR_HARNESS_CATALOG,
  OAR_MANAGED_HARNESSES,
  type StreamAppendRequest,
  type StreamAppendResponse,
} from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  createBubRuntime,
  createFxRuntime,
  createMiniMaxCodeRuntime,
  createOarRuntimeClientFor,
  createOiRuntime,
  createVibeRuntime,
  getManagedOarRuntime,
  museRuntime,
  type OarRuntimeClient,
  type OarRuntimeSession,
  oarWorkerSessionOptions,
  runOarWorkerSession,
} from '../src/index.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/harness',
  version: '0.154.0',
};

class DiagnosticFakeSession implements OarRuntimeSession {
  readonly id = 'native-s245-1';
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor(
    private readonly onPrompt: (
      session: DiagnosticFakeSession,
      input: string,
    ) => Promise<void> | void,
  ) {}

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<ControlOutcome> {
    const request = this.emitRequest('prompt-1', 'toRuntime', { kind: 'prompt', input });
    const response = this.emitResponse(request.id, { kind: 'accepted' });
    await this.onPrompt(this, input);
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const result = await this.prompt(input);
    return { landed: 'prompted', inputId: options?.inputId ?? 'deliver-1', result };
  }

  async abort(): Promise<ControlOutcome> {
    const request = this.emitRequest('abort-1', 'toRuntime', { kind: 'abort' });
    const response = this.emitResponse(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async dispose(): Promise<void> {}

  emitFrame(events: Frame['body']['events'], receivedAt = Date.now()): Frame {
    const seq = this.nextSeq++;
    const record: Frame = {
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt,
      kind: 'frame',
      body: { type: 'synthetic', native: null, events },
    };
    this.observer?.(record);
    return record;
  }

  private emitRequest(
    id: string,
    direction: 'toRuntime' | 'toApp',
    body: RequestBody,
  ): RequestRecord {
    const seq = this.nextSeq++;
    const record: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: Date.now(),
      kind: 'request',
      id,
      direction,
      body,
    };
    this.observer?.(record);
    return record;
  }

  private emitResponse(requestId: string, body: ResponseRecord['body']): ResponseRecord {
    const seq = this.nextSeq++;
    const record: ResponseRecord = {
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: Date.now(),
      kind: 'response',
      requestId,
      body,
    };
    this.observer?.(record);
    return record;
  }
}

function createRecordingAppend() {
  const records: StreamAppendRequest['records'][number][] = [];
  let lastGlobalSeq = 0;
  const append = async (req: StreamAppendRequest): Promise<StreamAppendResponse> => {
    records.push(...req.records);
    lastGlobalSeq += req.records.length;
    return {
      sessionId: req.sessionId,
      runEpoch: req.runEpoch,
      accepted: req.records.length,
      duplicates: 0,
      lastGlobalSeq,
    };
  };
  return { records, append };
}

describe('s245: @botiverse/oar 0.154.0 runtimes & diagnostics (onOpenStep, mcpStartupOf, observeStalls)', () => {
  it('wires muse + 5 community runtimes (bub, minimax-code, fx, vibe, oi) across oar-runtime and shared catalog', () => {
    expect(museRuntime.id).toBe('muse');
    expect(createBubRuntime().id).toBe('bub');
    expect(createMiniMaxCodeRuntime().id).toBe('minimax-code');
    expect(createFxRuntime().id).toBe('fx');
    expect(createVibeRuntime().id).toBe('vibe');
    expect(createOiRuntime().id).toBe('oi');

    const added = ['muse', 'bub', 'minimax-code', 'fx', 'vibe', 'oi'] as const;
    const managedIds = new Set(OAR_MANAGED_HARNESSES.map((entry) => entry.id));
    for (const id of added) {
      expect(harnessRuntimeSchema.safeParse(id).success).toBe(true);
      expect(OAR_HARNESS_CATALOG[id]).toBeDefined();
      expect(managedIds.has(id)).toBe(true);
      expect(getManagedOarRuntime(id).id).toBe(id);
      expect(createOarRuntimeClientFor(id)).toBeDefined();
    }
    expect(OAR_HARNESS_CATALOG.muse.community).toBeUndefined();
    for (const communityId of ['bub', 'minimax-code', 'fx', 'vibe', 'oi'] as const) {
      expect(OAR_HARNESS_CATALOG[communityId].community).toBe(true);
    }
  });

  it('wires onOpenStep telemetry through SessionOptions and preserves timed-out open steps on stream', async () => {
    const receivedSteps: OpenStep[] = [];
    const { records, append } = createRecordingAppend();

    const opts = oarWorkerSessionOptions(
      {
        cwd: '/tmp/s245',
        onOpenStep: (step) => receivedSteps.push(step),
      },
      undefined,
    );
    expect(typeof opts.telemetry?.onOpenStep).toBe('function');

    const failingClient: OarRuntimeClient = {
      async probeInstallation() {
        return INSTALLATION;
      },
      async openSession(_installation, sessionOptions: SessionOptions) {
        sessionOptions.telemetry?.onOpenStep?.({
          seq: 1,
          method: 'prepare',
          durationMs: 42,
          outcome: 'success',
        });
        sessionOptions.telemetry?.onOpenStep?.({
          seq: 2,
          method: 'initialize',
          durationMs: 120,
          timeoutMs: 30_000,
          outcome: 'success',
        });
        sessionOptions.telemetry?.onOpenStep?.({
          seq: 3,
          method: 'session/new',
          durationMs: 30_005,
          timeoutMs: 30_000,
          outcome: 'timed_out',
          errorClass: 'timeout',
        });
        throw new Error('session/new timed out after 30000ms');
      },
    };

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-open-step-1',
        runtime: 'muse',
        cwd: '/tmp/s245',
        prompt: 'hello',
        runEpoch: 1,
      },
      {
        createClient: () => failingClient,
        append,
        reportStatus: async () => {},
        onOpenStep: (step) => receivedSteps.push(step),
      },
    );

    expect(result.status).toBe('failed');
    expect(receivedSteps.map((s) => `${s.method}:${s.outcome}`)).toEqual([
      'prepare:success',
      'initialize:success',
      'session/new:timed_out',
    ]);
    const openStepRecords = records.filter(
      (r) => r.kind === 'lifecycle' && (r.payload as { event?: string })?.event === 'open_step',
    );
    expect(openStepRecords).toHaveLength(3);
    expect(openStepRecords[2]?.payload).toMatchObject({
      event: 'open_step',
      method: 'session/new',
      durationMs: 30_005,
      timeoutMs: 30_000,
      outcome: 'timed_out',
      errorClass: 'timeout',
    });
  });

  it('wires mcpStartupOf to surface failed MCP servers on boot without false-firing on ready servers', async () => {
    const failedReports: Array<ReadonlyMap<string, McpStartupStatus>> = [];
    const { records, append } = createRecordingAppend();

    const fakeSession = new DiagnosticFakeSession((session) => {
      session.emitFrame([
        { kind: 'mcp_server_startup', server: 'cairn_host', status: 'ready' },
        { kind: 'mcp_server_startup', server: 'broken_mcp', status: 'failed' },
      ]);
      session.emitFrame([
        { kind: 'text_delta', text: 'done', messageId: 'm-1' },
        { kind: 'turn_ended', outcome: { kind: 'completed' } },
      ]);
    });

    const client: OarRuntimeClient = {
      async probeInstallation() {
        return INSTALLATION;
      },
      async openSession() {
        return fakeSession;
      },
    };

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-mcp-startup-1',
        runtime: 'claude',
        cwd: '/tmp/s245',
        prompt: 'check mcp',
        runEpoch: 1,
      },
      {
        createClient: () => client,
        append,
        reportStatus: async () => {},
        onMcpStartupFailure: (failures) => failedReports.push(failures),
      },
    );

    expect(result.status).toBe('completed');
    expect(failedReports).toHaveLength(1);
    expect(failedReports[0]?.get('broken_mcp')).toBe('failed');
    expect(failedReports[0]?.has('cairn_host')).toBe(false);

    const mcpFailRecords = records.filter(
      (r) =>
        r.kind === 'lifecycle' && (r.payload as { event?: string })?.event === 'mcp_startup_failed',
    );
    expect(mcpFailRecords).toHaveLength(1);
    expect(mcpFailRecords[0]?.payload).toMatchObject({
      event: 'mcp_startup_failed',
      server: 'broken_mcp',
      status: 'failed',
    });
  });

  it('wires observeStalls to detect a silent active turn and emit session_stalled telemetry', async () => {
    const stalls: StallInfo[] = [];
    const { records, append } = createRecordingAppend();

    const fakeSession = new DiagnosticFakeSession(async (session) => {
      session.emitFrame([
        { kind: 'tool_call_started', callId: 'call-1', tool: 'bash', input: '{}' },
      ]);
      await new Promise((resolve) => setTimeout(resolve, 90));
      session.emitFrame([
        { kind: 'tool_call_ended', callId: 'call-1', result: 'ok' },
        { kind: 'turn_ended', outcome: { kind: 'completed' } },
      ]);
    });

    const client: OarRuntimeClient = {
      async probeInstallation() {
        return INSTALLATION;
      },
      async openSession() {
        return fakeSession;
      },
    };

    const result = await runOarWorkerSession(
      {
        sessionId: 'sess-stall-1',
        runtime: 'codex',
        cwd: '/tmp/s245',
        prompt: 'slow tool',
        runEpoch: 1,
      },
      {
        createClient: () => client,
        append,
        reportStatus: async () => {},
        stallAfterMs: 35,
        onStall: (info) => stalls.push(info),
      },
    );

    expect(result.status).toBe('completed');
    expect(stalls.length).toBeGreaterThanOrEqual(1);
    expect(stalls[0]?.lastRecordKind).toBe('frame:tool_call_started');
    expect(stalls[0]?.silentForMs).toBeGreaterThanOrEqual(35);

    const stallRecords = records.filter(
      (r) =>
        r.kind === 'lifecycle' && (r.payload as { event?: string })?.event === 'session_stalled',
    );
    expect(stallRecords.length).toBeGreaterThanOrEqual(1);
    expect(stallRecords[0]?.payload).toMatchObject({
      event: 'session_stalled',
      lastRecordKind: 'frame:tool_call_started',
    });
  });
});
