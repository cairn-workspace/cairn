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
import type {
  MachineOarSessionStatusBody,
  MachineOarWorkerEvent,
  StreamAppendRequest,
  StreamAppendResponse,
  StreamRecordInput,
} from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import type {
  OarRuntimeClient,
  OarRuntimeSession,
  OarWorkerInputQueue as OarWorkerInputQueueContract,
} from '../src/runtime/oar/worker-adapter.js';
import { runOarWorkerSession } from '../src/runtime/oar/worker-adapter.js';
import { OarWorkerSessionDispatcher } from '../src/runtime/oar/worker-stream.js';
import { OarWorkerInputQueue } from '../src/runtime/oar/worker-stream-dispatcher.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/agy',
  version: '1.5.25',
};

const DISPATCH: MachineOarWorkerEvent = {
  type: 'oar.worker',
  sessionId: 'session-1',
  runtime: 'antigravity',
  prompt: 'Inspect the repository',
  runEpoch: 1,
  clientMessageId: 'client-root',
};

function withPreparedCwd<T extends object>(input: T) {
  return { ...input, cwd: '/tmp/project' };
}

const COMPLETED = {
  status: 'completed' as const,
  runtimeSessionId: 'agy-native-input',
  unackedRecords: [],
};

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for worker input behavior');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

async function settleProbe<T>(
  promise: Promise<T>,
): Promise<{ settled: boolean; value?: T; error?: unknown }> {
  let result: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  void promise.then(
    (value) => {
      result = { settled: true, value };
    },
    (error) => {
      result = { settled: true, error };
    },
  );
  await flushMicrotasks(20);
  return result;
}

function payloadOf(record: StreamRecordInput): Record<string, unknown> {
  return record.payload as Record<string, unknown>;
}

class ControllableOarSession implements OarRuntimeSession {
  readonly id = 'agy-native-input';
  readonly promptCalls: string[] = [];
  readonly deliverCalls: { input: string; inputId: string | undefined }[] = [];
  readonly cursors: unknown[] = [];
  readonly log: RawEvent[] = [];
  disposed = false;
  promptImplementation:
    | ((input: string, request: RequestRecord) => Promise<ControlOutcome>)
    | undefined;
  deliverImplementation:
    | ((input: string, request: RequestRecord) => Promise<DeliverResult>)
    | undefined;
  private status: 'idle' | 'running' = 'idle';
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor() {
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
    const request = this.request(`prompt-${this.promptCalls.length}`, 'toRuntime', {
      kind: 'prompt',
      input,
    });
    // OAR contract: a valid prompt recorded while the root turn is running is
    // rejected as busy. Only deliver()/steerOrQueue() may carry a follow-up.
    if (this.status === 'running') {
      const response = this.respond(request.id, {
        kind: 'rejected',
        code: 'busy',
        reason: 'a turn is already running',
      });
      return {
        kind: 'rejected',
        seq: request.seq,
        requestId: request.id,
        code: 'busy',
        reason: 'a turn is already running',
        request,
        response,
      };
    }
    this.status = 'running';
    if (this.promptImplementation) return this.promptImplementation(input, request);
    return this.acceptPrompt(request);
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const inputId = options?.inputId ?? `deliver-${this.deliverCalls.length + 1}`;
    this.deliverCalls.push({ input, inputId: options?.inputId });
    if (this.status !== 'running') {
      const outcome = await this.prompt(input);
      return outcome.kind === 'rejected'
        ? {
            landed: 'rejected',
            inputId,
            code: outcome.code,
            reason: outcome.reason,
            result: outcome,
          }
        : { landed: 'prompted', inputId, result: outcome };
    }
    const request = this.request('steer-1', 'toRuntime', { kind: 'steer', input, inputId });
    if (this.deliverImplementation) return this.deliverImplementation(input, request);
    const response = this.respond(request.id, { kind: 'accepted' });
    return {
      landed: 'steered',
      inputId,
      result: { kind: 'accepted', seq: request.seq, requestId: request.id, request, response },
    };
  }

  acceptPrompt(request: RequestRecord): ControlOutcome {
    const response = this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  completeTurn(): void {
    this.status = 'idle';
    this.frame([{ kind: 'turn_ended', outcome: { kind: 'completed' } }]);
  }

  async abort(): Promise<ControlOutcome> {
    const request = this.request('abort-1', 'toRuntime', { kind: 'abort' });
    const response = this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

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
    this.log.push(record);
    this.observer?.(record);
    return record;
  }
}

function appendAck(input: StreamAppendRequest): StreamAppendResponse {
  return {
    sessionId: input.sessionId,
    runEpoch: input.runEpoch,
    accepted: input.records.length,
    duplicates: 0,
    lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
  };
}

function createHarness(appendImpl?: (input: StreamAppendRequest) => Promise<StreamAppendResponse>) {
  const session = new ControllableOarSession();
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
  const append = vi.fn((input: StreamAppendRequest) => {
    appends.push(input);
    if (appendImpl) return appendImpl(input);
    return Promise.resolve(appendAck(input));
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

function appendedRecords(harness: ReturnType<typeof createHarness>): StreamRecordInput[] {
  return harness.appends.flatMap((input) => input.records);
}

function dispatchFor(runEpoch: number): MachineOarWorkerEvent {
  return {
    ...DISPATCH,
    runEpoch,
    clientMessageId: `client-epoch-${runEpoch}`,
  };
}

describe('OAR worker input correctness', () => {
  test('oar.worker.input reaches the exact live adapter queue; foreign sessions and epochs are ignored', async () => {
    const queues = new Map<number, OarWorkerInputQueueContract>();
    const releaseRun = new Map<number, () => void>();
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (input) => appendAck(input),
      reportStatus: async () => ({}),
      runSession: (input, options) => {
        if (!options.inputs) throw new Error('dispatcher did not pass the input queue');
        queues.set(input.runEpoch, options.inputs);
        return new Promise((resolve) => {
          releaseRun.set(input.runEpoch, () => resolve(COMPLETED));
        });
      },
    });

    dispatcher.enqueue(dispatchFor(1));
    await waitFor(() => queues.has(1));
    dispatcher.enqueue(dispatchFor(2));

    const firstLiveInput = queues.get(1)?.next();
    if (!firstLiveInput) throw new Error('epoch 1 input queue was not installed');
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: 'another-session',
      runEpoch: 1,
      text: 'wrong session',
    });
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: DISPATCH.sessionId,
      runEpoch: 99,
      text: 'wrong epoch',
    });
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: DISPATCH.sessionId,
      runEpoch: 1,
      text: 'live follow-up',
      clientMessageId: 'client-live-input',
    });

    const delivered = await settleProbe(firstLiveInput);
    expect(delivered.settled).toBe(true);
    expect(delivered.value).toEqual({
      text: 'live follow-up',
      clientMessageId: 'client-live-input',
    });

    releaseRun.get(1)?.();
    await waitFor(() => queues.has(2));
    releaseRun.get(2)?.();
    await dispatcher.dispose();
  });

  test('owner input is appended as a user record before the contract delivers the running follow-up', async () => {
    let releaseUserAppend = () => {};
    const userAppendGate = new Promise<void>((resolve) => {
      releaseUserAppend = resolve;
    });
    const harness = createHarness(async (input) => {
      if (
        input.records.some(
          (record) => record.kind === 'user' && payloadOf(record).text === 'follow up',
        )
      ) {
        await userAppendGate;
      }
      return appendAck(input);
    });
    const inputs = new OarWorkerInputQueue();

    let runSettled = false;
    const run = runOarWorkerSession(withPreparedCwd(DISPATCH), {
      ...adapterOptions(harness),
      inputs,
    }).finally(() => {
      runSettled = true;
    });
    await waitFor(() => harness.session.promptCalls.includes(DISPATCH.prompt));

    inputs.push({ text: 'follow up', clientMessageId: 'client-follow-up' });
    await waitFor(() =>
      appendedRecords(harness).some(
        (record) => record.kind === 'user' && payloadOf(record).text === 'follow up',
      ),
    );
    await flushMicrotasks();
    expect(harness.session.deliverCalls).toEqual([]);

    releaseUserAppend();
    await waitFor(() => harness.session.deliverCalls.length > 0 || runSettled);
    if (!runSettled) harness.session.completeTurn();
    const result = await run;

    expect(result.status).toBe('completed');
    expect(harness.session.promptCalls).toEqual([DISPATCH.prompt]);
    const deliveredInputId = harness.session.deliverCalls[0]?.inputId;
    expect(deliveredInputId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu,
    );
    expect(deliveredInputId).not.toBe('client-follow-up');
    expect(harness.session.deliverCalls).toEqual([
      { input: 'follow up', inputId: deliveredInputId },
    ]);
    const records = appendedRecords(harness);
    const ownerRecordIndex = records.findIndex(
      (record) => record.kind === 'user' && payloadOf(record).text === 'follow up',
    );
    const deliveredIndex = records.findIndex(
      (record) =>
        record.kind === 'user' &&
        payloadOf(record).control === 'steer' &&
        payloadOf(record).inputId === deliveredInputId,
    );
    expect(ownerRecordIndex).toBeGreaterThanOrEqual(0);
    expect(deliveredIndex).toBeGreaterThan(ownerRecordIndex);
    expect(records[ownerRecordIndex]).toMatchObject({
      kind: 'user',
      payload: { text: 'follow up', clientMessageId: 'client-follow-up' },
    });
  });

  test('terminal completion wins a simultaneous input race and does not resurrect the worker', async () => {
    const harness = createHarness();
    const inputs = new OarWorkerInputQueue();

    const run = runOarWorkerSession(withPreparedCwd(DISPATCH), {
      ...adapterOptions(harness),
      inputs,
    });
    await waitFor(() => harness.session.promptCalls.includes(DISPATCH.prompt));
    await flushMicrotasks();

    inputs.push({ text: 'too late', clientMessageId: 'client-too-late' });
    harness.session.completeTurn();
    const result = await run;

    expect(result.status).toBe('completed');
    expect(harness.session.promptCalls).toEqual([DISPATCH.prompt]);
    expect(
      appendedRecords(harness).some(
        (record) =>
          record.kind === 'user' &&
          (payloadOf(record).text === 'too late' || payloadOf(record).input === 'too late'),
      ),
    ).toBe(false);
  });

  test('closing the input queue discards undelivered input instead of resurrecting it later', async () => {
    const queue = new OarWorkerInputQueue();
    queue.push({ text: 'stale input', clientMessageId: 'client-stale' });

    queue.close();

    await expect(queue.next()).resolves.toBeNull();
  });

  test('terminal completion releases a stuck contract delivery and the dispatcher closes the queue', async () => {
    const harness = createHarness();
    harness.session.deliverImplementation = async (input) => {
      if (input === 'follow up') return new Promise<DeliverResult>(() => {});
      throw new Error(`unexpected delivery: ${input}`);
    };
    let liveInputs: OarWorkerInputQueueContract | undefined;
    const dispatcher = new OarWorkerSessionDispatcher({
      append: harness.append,
      reportStatus: harness.reportStatus,
      adapter: {
        createClient: () => harness.client,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
      },
      runSession: (input, options) => {
        liveInputs = options.inputs;
        return runOarWorkerSession(withPreparedCwd(input), options);
      },
    });

    dispatcher.enqueue(DISPATCH);
    await waitFor(() => harness.session.promptCalls.includes(DISPATCH.prompt));
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: DISPATCH.sessionId,
      runEpoch: DISPATCH.runEpoch,
      text: 'follow up',
      clientMessageId: 'client-stuck-input',
    });
    await waitFor(() => harness.session.deliverCalls.some((call) => call.input === 'follow up'));

    harness.session.completeTurn();
    await waitFor(() =>
      harness.statuses.some(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'completed',
      ),
    );
    await dispatcher.dispose();

    if (!liveInputs) throw new Error('the dispatcher did not expose the live input queue');
    const closed = await settleProbe(liveInputs.next());
    expect(closed).toMatchObject({ settled: true, value: null });
  });
});
