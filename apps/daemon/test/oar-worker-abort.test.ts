import type {
  AvailableInstallation,
  ControlOutcome,
  DeliverResult,
  RawEvent,
  RequestBody,
  RequestRecord,
  ResponseRecord,
} from '@botiverse/oar';
import type {
  MachineOarSessionStatusBody,
  MachineOarWorkerEvent,
  MachineStreamEvent,
  StreamAppendRequest,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import type { OarRuntimeClient, OarRuntimeSession } from '../src/engine/oar/worker-adapter.js';
import { runOarWorkerSession } from '../src/engine/oar/worker-adapter.js';
import {
  createOarWorkerStreamEventHandler,
  OarWorkerSessionDispatcher,
} from '../src/engine/oar/worker-stream.js';

type FrameRecord = Extract<RawEvent, { kind: 'frame' }>;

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
  clientMessageId: 'client-1',
};

function withPreparedCwd<T extends object>(input: T) {
  return { ...input, cwd: '/tmp/project' };
}

function acceptedControlOutcome(sessionId: string, id: string): ControlOutcome {
  const request: RequestRecord = {
    sessionId,
    agentPath: [],
    seq: 0,
    receivedAt: 1,
    kind: 'request',
    id,
    direction: 'toRuntime',
    body: { kind: 'abort' },
  };
  const response: ResponseRecord = {
    sessionId,
    agentPath: [],
    seq: 1,
    receivedAt: 2,
    kind: 'response',
    requestId: id,
    body: { kind: 'accepted' },
  };
  return { kind: 'accepted', seq: 0, requestId: id, request, response };
}

class HangingOarSession implements OarRuntimeSession {
  readonly id = 'agy-native-abort';
  readonly promptCalls: string[] = [];
  readonly stopTaskCalls: string[] = [];
  abortCalls = 0;
  disposeCalls = 0;
  abortEmitsTurnEnd = false;
  stopTaskRejects = false;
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
    return new Promise<ControlOutcome>(() => {});
  }

  async deliver(): Promise<DeliverResult> {
    throw new Error('unexpected deliver while the root prompt is hanging');
  }

  async abort(): Promise<ControlOutcome> {
    this.abortCalls += 1;
    if (this.abortEmitsTurnEnd) {
      this.frame([{ kind: 'turn_ended', outcome: { kind: 'aborted' } }]);
    }
    return acceptedControlOutcome(this.id, `abort-${this.abortCalls}`);
  }

  async stopTask(taskId: string): Promise<ControlOutcome> {
    this.stopTaskCalls.push(taskId);
    const id = `stop-${this.stopTaskCalls.length}`;
    if (!this.stopTaskRejects) return acceptedControlOutcome(this.id, id);
    const request = this.request(id, { kind: 'stop_task', taskId });
    const response = this.respond(id, {
      kind: 'rejected',
      code: 'runtime_refused',
      reason: 'the background task already finished',
    });
    return {
      kind: 'rejected',
      seq: request.seq,
      requestId: id,
      code: 'runtime_refused',
      reason: 'the background task already finished',
      request,
      response,
    };
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
  }

  private frame(events: FrameRecord['body']['events']): void {
    const seq = this.nextSeq++;
    this.observer?.({
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'frame',
      body: { type: 'fake/frame', native: { fake: true }, events },
    });
  }

  private request(id: string, body: RequestBody): RequestRecord {
    const seq = this.nextSeq++;
    return this.emit({
      sessionId: this.id,
      agentPath: [],
      seq,
      receivedAt: 1_000 + seq,
      kind: 'request',
      id,
      direction: 'toRuntime',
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

  private emit<T extends RawEvent>(record: T): T {
    this.observer?.(record);
    return record;
  }
}

function appendAck(input: StreamAppendRequest) {
  return {
    sessionId: input.sessionId,
    runEpoch: input.runEpoch,
    accepted: input.records.length,
    duplicates: 0,
    lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
  };
}

async function flushMicrotasks(turns = 10): Promise<void> {
  for (let index = 0; index < turns; index += 1) await Promise.resolve();
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for worker control behavior');
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

function workerControlEvent(
  type: 'oar.worker.abort' | 'oar.worker.dispose',
  overrides?: { sessionId?: string; runEpoch?: number },
): MachineStreamEvent;
function workerControlEvent(
  type: 'oar.worker.stopTask',
  overrides: { sessionId?: string; runEpoch?: number; taskId: string },
): MachineStreamEvent;
function workerControlEvent(
  type: 'oar.worker.abort' | 'oar.worker.dispose' | 'oar.worker.stopTask',
  overrides: { sessionId?: string; runEpoch?: number; taskId?: string } = {},
): MachineStreamEvent {
  const sessionId = overrides.sessionId ?? DISPATCH.sessionId;
  const runEpoch = overrides.runEpoch ?? DISPATCH.runEpoch;
  if (type === 'oar.worker.stopTask') {
    return { type, sessionId, runEpoch, taskId: overrides.taskId ?? '' };
  }
  return { type, sessionId, runEpoch };
}

function createRunningWorker(
  options: {
    openGate?: Promise<void>;
    mapSession?: (session: HangingOarSession) => OarRuntimeSession;
  } = {},
) {
  const session = new HangingOarSession();
  const client: OarRuntimeClient = {
    probeInstallation: async () => INSTALLATION,
    openSession: async () => {
      await options.openGate;
      return options.mapSession?.(session) ?? session;
    },
  };
  const statuses: MachineOarSessionStatusBody[] = [];
  const errors: Array<{ error: unknown; sessionId: string }> = [];
  const dispatcher = new OarWorkerSessionDispatcher({
    append: async (input) => appendAck(input),
    reportStatus: async (input) => {
      statuses.push(input);
    },
    onError: (error, sessionId) => {
      errors.push({ error, sessionId });
    },
    adapter: {
      createClient: () => client,
      retryBaseMs: 0,
      retryMaxMs: 0,
      sleep: async () => {},
    },
    runSession: (input, options) => runOarWorkerSession(withPreparedCwd(input), options),
  });
  const handler = createOarWorkerStreamEventHandler({ dispatcher });
  return { session, statuses, errors, dispatcher, handler };
}

describe('OAR worker abort control', () => {
  test('abort reaches the exact live session once and settles the hanging run as failed', async () => {
    const { session, statuses, errors, dispatcher, handler } = createRunningWorker();

    handler(DISPATCH);
    await waitFor(() => session.promptCalls.length === 1);

    handler(workerControlEvent('oar.worker.abort'));
    await waitFor(() => session.abortCalls === 1);
    await waitFor(() =>
      statuses.some(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'failed',
      ),
    );

    handler(workerControlEvent('oar.worker.abort'));
    handler(workerControlEvent('oar.worker.abort', { runEpoch: 99 }));
    handler(workerControlEvent('oar.worker.abort', { sessionId: 'another-session' }));
    await flushMicrotasks();

    expect(session.abortCalls).toBe(1);
    expect(
      statuses.filter(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'failed',
      ),
    ).toHaveLength(1);
    expect(errors.map(({ error }) => String(error))).toContain(
      'Error: the worker session was aborted by the server',
    );
    await dispatcher.dispose();
  });

  test('dispose reaches the live session and settles the hanging run as failed', async () => {
    const { session, statuses, dispatcher, handler } = createRunningWorker();

    handler(DISPATCH);
    await waitFor(() => session.promptCalls.length === 1);
    handler(workerControlEvent('oar.worker.dispose'));

    await waitFor(() => session.disposeCalls > 0);
    await waitFor(() =>
      statuses.some(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'failed',
      ),
    );
    await dispatcher.dispose();
  });

  test('stopTask routes only the matching epoch task id without aborting the root turn', async () => {
    const { session, statuses, dispatcher, handler } = createRunningWorker();

    handler(DISPATCH);
    await waitFor(() => session.promptCalls.length === 1);
    handler(workerControlEvent('oar.worker.stopTask', { runEpoch: 99, taskId: 'wrong-epoch' }));
    handler(
      workerControlEvent('oar.worker.stopTask', {
        sessionId: 'another-session',
        taskId: 'wrong-session',
      }),
    );
    handler(workerControlEvent('oar.worker.stopTask', { taskId: 'task-1' }));

    await waitFor(() => session.stopTaskCalls.length === 1);
    await flushMicrotasks();

    expect(session.stopTaskCalls).toEqual(['task-1']);
    expect(session.abortCalls).toBe(0);
    expect(statuses.some((status) => status.status === 'failed')).toBe(false);

    handler(workerControlEvent('oar.worker.abort'));
    await waitFor(() =>
      statuses.some(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'failed',
      ),
    );
    await dispatcher.dispose();
  });

  test('a rejected stopTask response does not fail or dispose the healthy root turn', async () => {
    const { session, statuses, dispatcher, handler } = createRunningWorker();
    session.stopTaskRejects = true;

    handler(DISPATCH);
    await waitFor(() => session.promptCalls.length === 1);
    handler(workerControlEvent('oar.worker.stopTask', { taskId: 'task-1' }));

    await waitFor(() => session.stopTaskCalls.length === 1);
    await flushMicrotasks(30);

    expect(session.abortCalls).toBe(0);
    expect(session.disposeCalls).toBe(0);
    expect(statuses.some((status) => status.status === 'failed')).toBe(false);

    handler(workerControlEvent('oar.worker.abort'));
    await waitFor(() => session.abortCalls === 1);
    await waitFor(() =>
      statuses.some(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'failed',
      ),
    );
    await dispatcher.dispose();
  });

  test('abort keeps the server-attributed error even when the runtime emits an aborted turn', async () => {
    const { session, statuses, errors, dispatcher, handler } = createRunningWorker();
    session.abortEmitsTurnEnd = true;

    handler(DISPATCH);
    await waitFor(() => session.promptCalls.length === 1);
    handler(workerControlEvent('oar.worker.abort'));

    await waitFor(() =>
      statuses.some(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'failed',
      ),
    );

    expect(
      errors.map(({ error }) => (error instanceof Error ? error.message : String(error))),
    ).toEqual(['the worker session was aborted by the server']);
    await dispatcher.dispose();
  });

  test('abort before attach is remembered, aborts the opened session, and never spends a prompt', async () => {
    let releaseOpen = () => {};
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve;
    });
    const { session, statuses, dispatcher, handler } = createRunningWorker({ openGate });

    handler(DISPATCH);
    await flushMicrotasks();
    handler(workerControlEvent('oar.worker.abort'));
    releaseOpen();

    await waitFor(() => session.abortCalls === 1);
    await waitFor(() =>
      statuses.some(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'failed',
      ),
    );

    expect(session.promptCalls).toEqual([]);
    expect(statuses.some((status) => status.status === 'active')).toBe(false);
    await dispatcher.dispose();
  });

  test('stopTask without native single-task control reports the error without touching the root turn', async () => {
    const withoutStopTask = (session: HangingOarSession): OarRuntimeSession => ({
      id: session.id,
      rawEvents: (observer) => session.rawEvents(observer),
      prompt: (input) => session.prompt(input),
      deliver: () => session.deliver(),
      abort: () => session.abort(),
      dispose: () => session.dispose(),
    });
    const { session, statuses, errors, dispatcher, handler } = createRunningWorker({
      mapSession: withoutStopTask,
    });

    handler(DISPATCH);
    await waitFor(() => session.promptCalls.length === 1);
    handler(workerControlEvent('oar.worker.stopTask', { taskId: 'task-1' }));

    await waitFor(() =>
      errors.some(({ error }) =>
        String(error).includes('does not support stopping an individual task'),
      ),
    );
    expect(session.abortCalls).toBe(0);
    expect(statuses.some((status) => status.status === 'failed')).toBe(false);

    handler(workerControlEvent('oar.worker.abort'));
    await waitFor(() =>
      statuses.some(
        (status) => status.sessionId === DISPATCH.sessionId && status.status === 'failed',
      ),
    );
    await dispatcher.dispose();
  });
});
