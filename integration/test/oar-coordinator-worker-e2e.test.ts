import { join } from 'node:path';
import type { StreamAppendRequest, StreamReadResponse, StreamRecord } from '@cairn/shared';
import {
  oarWorkerDispatchResponseSchema,
  REPLY_UI_VS_HTML_PROMPT,
  RUNNER_PROTOCOL_VERSION,
  streamReadResponseSchema,
  streamServerEventSchema,
} from '@cairn/shared';
import { expect, test } from 'vitest';
import { MachineClient } from '../../apps/daemon/src/machine-client.js';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  runOarWorkerSession,
  runtimeInputIdForClientMessage,
} from '../../apps/daemon/src/runtime/oar/worker-adapter.js';
import {
  type OarWorkerMachineStreamClient,
  startOarWorkerMachineStream,
} from '../../apps/daemon/src/runtime/oar/worker-stream.js';
import type { AppContext } from '../../apps/server/src/context.js';
import { oarWorkerDispatchOf } from '../../apps/server/src/routes/oar-streams.js';
import { buildWorkerHelperInstructions } from '../../apps/server/src/services/oar/hierarchical-workers.js';
import {
  dispatchOarWorker,
  type OarWorkerDispatchDeps,
  relayOarWorkerInput,
} from '../../apps/server/src/services/oar/oar-worker-dispatch.js';
import { WORKER_HAND_BACK_INSTRUCTIONS } from '../../apps/server/src/services/oar/worker-hand-back.js';
import { makeTestTempDir } from '../../scripts/testing/test-tmpdir.mjs';
import { bootRealServer, type RealServer, waitFor } from './helpers.js';

const ROOT_PROMPT = 'Inspect the repository';
const FOLLOW_UP = 'Continue with the tests';
const DISPATCH_ID = 'owner-dispatch-e2e-1';
const FOLLOW_UP_ID = 'owner-follow-up-e2e-1';
const WORKER_CWD = '/tmp/project';
const RUNTIME_SESSION_ID = 'fake-runtime-e2e';
const THINKING_TEXT = 'Checking the test layout';
const ASSISTANT_TEXT = 'The worker is ready';

type RawEvent = Parameters<Parameters<OarRuntimeSession['rawEvents']>[0]>[0];
type RequestRecord = Extract<RawEvent, { kind: 'request' }>;
type ResponseRecord = Extract<RawEvent, { kind: 'response' }>;
type FrameRecord = Extract<RawEvent, { kind: 'frame' }>;
type FrameEvents = FrameRecord['body']['events'];
type ControlOutcome = Awaited<ReturnType<OarRuntimeSession['prompt']>>;
type DeliverOptions = NonNullable<Parameters<OarRuntimeSession['deliver']>[1]>;
type DeliverResult = Awaited<ReturnType<OarRuntimeSession['deliver']>>;
type SessionOptions = Parameters<OarRuntimeClient['openSession']>[1];

/**
 * Conforming fake OAR runtime for a live root turn: prompt() rejects `busy`
 * while running, and deliver() accepts a running follow-up with the runtime's
 * UUID input id.
 */
class MockOarSession implements OarRuntimeSession {
  readonly id = RUNTIME_SESSION_ID;
  readonly promptCalls: string[] = [];
  readonly deliverCalls: { input: string; inputId: string | undefined }[] = [];
  readonly log: RawEvent[] = [];
  disposed = false;
  private turn: 'idle' | 'running' = 'idle';
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor() {
    const open = this.request('open-1', 'toRuntime', { kind: 'open', placement: 'auto' });
    this.respond(open.id, { kind: 'opened', placement: 'isolated' });
  }

  rawEvents(
    observer: Parameters<OarRuntimeSession['rawEvents']>[0],
    cursor?: Parameters<OarRuntimeSession['rawEvents']>[1],
  ): () => void {
    this.observer = observer;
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
    if (this.turn === 'running') {
      this.respond(request.id, {
        kind: 'rejected',
        code: 'busy',
        reason: 'a turn is already running',
      });
      return {
        kind: 'rejected',
        code: 'busy',
        reason: 'a turn is already running',
      };
    }
    this.turn = 'running';
    this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted' };
  }

  async deliver(input: string, options?: DeliverOptions): Promise<DeliverResult> {
    const inputId = options?.inputId ?? `deliver-${this.deliverCalls.length + 1}`;
    this.deliverCalls.push({ input, inputId: options?.inputId });
    if (this.turn !== 'running') {
      const outcome = await this.prompt(input);
      return outcome.kind === 'rejected'
        ? {
            landed: 'rejected',
            inputId,
            code: outcome.code,
            reason: outcome.reason,
          }
        : { landed: 'prompted', inputId, result: outcome };
    }
    const request = this.request(`steer-${this.deliverCalls.length}`, 'toRuntime', {
      kind: 'steer',
      input,
      inputId,
    });
    this.respond(request.id, { kind: 'accepted' });
    return {
      landed: 'steered',
      inputId,
      result: { kind: 'accepted' },
    };
  }

  emitToolStarted(callId: string, tool: string): void {
    this.frame([{ kind: 'tool_call_started', callId, tool }]);
  }

  emitToolEnded(callId: string): void {
    this.frame([{ kind: 'tool_call_ended', callId, result: 'ok' }]);
  }

  emitThinking(text: string): void {
    this.frame([{ kind: 'reasoning', content: { kind: 'text', text } }]);
  }

  emitAssistant(text: string): void {
    this.frame([{ kind: 'text_delta', text }]);
  }

  completeTurn(): void {
    this.turn = 'idle';
    this.frame([{ kind: 'turn_ended', outcome: { kind: 'completed' } }]);
  }

  async abort(): Promise<ControlOutcome> {
    const request = this.request('abort-1', 'toRuntime', { kind: 'abort' });
    this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted' };
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }

  private request(
    id: string,
    direction: RequestRecord['direction'],
    body: RequestRecord['body'],
  ): RequestRecord {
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

  private frame(events: FrameEvents): FrameRecord {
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

function createFakeRuntimeClient(session: MockOarSession) {
  const openedOptions: SessionOptions[] = [];
  const client: OarRuntimeClient = {
    async probeInstallation() {
      return {
        kind: 'available',
        via: 'executable',
        command: '/fake/agy',
        version: '0.0.0-fake',
      };
    },
    async openSession(_installation, options) {
      openedOptions.push(options);
      return session;
    },
  };
  return { client, openedOptions };
}

function machineBoundary(serverUrl: string, token: string): OarWorkerMachineStreamClient {
  const client = new MachineClient({ serverUrl, getToken: () => token });
  return {
    stream: (signal, onEvent, onConnected) => client.stream(signal, onEvent, onConnected),
    appendOarSessionRecords: (sessionId, body) => client.appendOarSessionRecords(sessionId, body),
    reportOarSessionStatus: (sessionId, body) => client.reportOarSessionStatus(sessionId, body),
  };
}

async function enrollRunner(server: RealServer): Promise<{ machineId: string; token: string }> {
  const response = await fetch(`${server.url}/api/machine/enroll`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${server.apiKey}`,
    },
    body: JSON.stringify({
      teamId: server.teamId,
      name: 'oar-coordinator-e2e-runner',
      cliVersion: '0.0.0-test',
      capabilities: { mcpServers: [], skills: [], runnerProtocolVersion: RUNNER_PROTOCOL_VERSION },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { machineId: string; token: string };
}

function workerDispatchDeps(server: RealServer, homeDir: string): OarWorkerDispatchDeps {
  return oarWorkerDispatchOf({
    db: server.db,
    machineHub: server.svc.machineHub,
    homeDir,
    team: { id: server.teamId },
  } as unknown as AppContext);
}

async function readOwnerRecords(serverUrl: string, sessionId: string): Promise<StreamReadResponse> {
  const response = await fetch(
    `${serverUrl}/api/oar/sessions/${sessionId}/records?viewKind=worker&limit=1000`,
  );
  expect(response.status).toBe(200);
  return streamReadResponseSchema.parse(await response.json());
}

async function readSession(
  serverUrl: string,
  sessionId: string,
): Promise<{ status: string; runtimeSessionId: string | null }> {
  const response = await fetch(`${serverUrl}/api/oar/sessions/${sessionId}`);
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    session: { status: string; runtimeSessionId: string | null };
  };
  return body.session;
}

async function mintStreamTicket(serverUrl: string): Promise<string> {
  const response = await fetch(`${serverUrl}/api/auth/stream-ticket`, { method: 'POST' });
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    ticket: string;
    expiresAt: number;
    transport: string;
  };
  expect(typeof body.ticket).toBe('string');
  expect(body.ticket.length).toBeGreaterThan(0);
  expect(body.expiresAt).toBeGreaterThan(Date.now());
  return body.ticket;
}

interface OwnerEventStream {
  readonly records: StreamRecord[];
  waitForGlobalSeq(globalSeq: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

async function openOwnerEventStream(
  serverUrl: string,
  sessionId: string,
  ticket: string,
  afterSeq: number,
): Promise<OwnerEventStream> {
  const controller = new AbortController();
  const response = await fetch(
    `${serverUrl}/api/oar/sessions/${sessionId}/events?afterSeq=${afterSeq}&ticket=${encodeURIComponent(ticket)}`,
    { signal: controller.signal },
  );
  expect(response.status).toBe(200);
  if (!response.body) throw new Error('owner events response has no body');
  const records: StreamRecord[] = [];
  const waiters = new Set<() => void>();
  let pumpFailure: unknown;
  const pump = (async () => {
    const reader = response.body?.getReader();
    if (!reader) throw new Error('owner events response has no reader');
    const decoder = new TextDecoder();
    let buffered = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        let index = buffered.indexOf('\n\n');
        while (index >= 0) {
          const frame = buffered.slice(0, index);
          buffered = buffered.slice(index + 2);
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (data !== '') {
            const event = streamServerEventSchema.parse(JSON.parse(data));
            if (event.type === 'records') records.push(...event.records);
          }
          index = buffered.indexOf('\n\n');
        }
        for (const waiter of [...waiters]) waiter();
      }
    } catch (error) {
      if (!controller.signal.aborted) pumpFailure = error;
    }
  })();

  return {
    records,
    waitForGlobalSeq(globalSeq, timeoutMs = 10_000) {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          cleanup();
          reject(
            new Error(
              `timed out waiting for globalSeq ${globalSeq}; saw ${records.map((r) => r.globalSeq).join(',')}`,
            ),
          );
        }, timeoutMs);
        const check = () => {
          if (records.some((record) => record.globalSeq >= globalSeq)) {
            cleanup();
            resolve();
          } else if (pumpFailure !== undefined) {
            cleanup();
            reject(pumpFailure);
          }
        };
        const cleanup = () => {
          clearTimeout(timer);
          waiters.delete(check);
        };
        waiters.add(check);
        check();
      });
    },
    async close() {
      controller.abort();
      await pump;
      if (pumpFailure !== undefined) throw pumpFailure;
    },
  };
}

function payloadOf(record: StreamRecord): Record<string, unknown> {
  return record.payload as Record<string, unknown>;
}

function assertContiguousUnique(records: readonly StreamRecord[]): void {
  expect(records.map((record) => record.globalSeq)).toEqual(records.map((_, index) => index + 1));
  expect(new Set(records.map((record) => record.globalSeq)).size).toBe(records.length);
}

function recordInputs(records: readonly StreamRecord[]): StreamAppendRequest['records'] {
  return records.map(({ oarSeq, at, kind, payload }) => ({ oarSeq, at, kind, payload }));
}

test('coordinator dispatch, daemon worker loop, owner SSE and restart form one lossless single-task path', async () => {
  const durableRoot = makeTestTempDir('it-oar-coordinator-e2e-');
  const dbPath = join(durableRoot, 'server.db');
  const homeDir = join(durableRoot, 'home');

  const first = await bootRealServer({
    providerBaseUrl: 'http://127.0.0.1:9',
    bare: true,
    dbPath,
    homeDir,
  });
  const enrolled = await enrollRunner(first);
  const fakeSession = new MockOarSession();
  const fakeRuntime = createFakeRuntimeClient(fakeSession);
  let connected!: () => void;
  const connectedPromise = new Promise<void>((resolve) => {
    connected = resolve;
  });
  const stream = startOarWorkerMachineStream({
    client: machineBoundary(first.url, enrolled.token),
    signal: new AbortController().signal,
    sleep: async () => {},
    initialBackoffMs: 1,
    maxBackoffMs: 1,
    onConnected: connected,
    runSession: (input, options) => runOarWorkerSession({ ...input, cwd: WORKER_CWD }, options),
    adapter: {
      createClient: () => fakeRuntime.client,
      retryBaseMs: 1,
      retryMaxMs: 1,
      sleep: async () => {},
    },
  });
  let workerSessionId = '';
  let finalReadback!: StreamReadResponse;

  try {
    await connectedPromise;
    await waitFor(() => first.svc.machineHub?.isConnected(enrolled.machineId) === true, 10_000, 5);

    const oar = workerDispatchDeps(first, homeDir);

    const dispatchParams = {
      machineId: enrolled.machineId,
      prompt: ROOT_PROMPT,
      clientMessageId: DISPATCH_ID,
      parentChiefThreadId: 'thread-oar-coordinator-e2e',
    };
    const dispatch = oarWorkerDispatchResponseSchema.parse(
      await dispatchOarWorker(oar, dispatchParams),
    );
    workerSessionId = dispatch.workerSessionId;
    expect(dispatch).toMatchObject({
      requestId: DISPATCH_ID,
      machineId: enrolled.machineId,
      status: 'opening',
    });

    const retried = oarWorkerDispatchResponseSchema.parse(
      await dispatchOarWorker(oar, dispatchParams),
    );
    expect(retried.workerSessionId).toBe(dispatch.workerSessionId);
    expect(retried.requestId).toBe(DISPATCH_ID);

    await waitFor(() => fakeSession.promptCalls.includes(ROOT_PROMPT), 10_000, 5);
    expect(fakeRuntime.openedOptions).toHaveLength(1);
    expect(fakeRuntime.openedOptions[0]).toMatchObject({
      cwd: WORKER_CWD,
      appendSystemPrompt: `${buildWorkerHelperInstructions('inherit')}\n\n${WORKER_HAND_BACK_INSTRUCTIONS}\n\n${REPLY_UI_VS_HTML_PROMPT}`,
      endTurnProcessesOnAbort: true,
      nativeMemoryDefault: 'off',
    });
    expect(
      Object.keys(fakeRuntime.openedOptions[0] ?? {}).every(
        (key) =>
          key === 'cwd' ||
          key === 'env' ||
          key === 'appendSystemPrompt' ||
          key === 'endTurnProcessesOnAbort' ||
          key === 'nativeMemoryDefault' ||
          key === 'sessionLogUpload' ||
          key === 'modelRequests' ||
          key === 'userQuestions' ||
          key === 'retainedBytes' ||
          key === 'telemetry',
      ),
    ).toBe(true);
    for (const value of Object.values(fakeRuntime.openedOptions[0]?.env ?? {})) {
      expect(value).toBeNull();
    }
    expect(fakeSession.promptCalls).toEqual([ROOT_PROMPT]);

    fakeSession.emitToolStarted('call-1', 'shell');
    fakeSession.emitThinking(THINKING_TEXT);
    fakeSession.emitAssistant(ASSISTANT_TEXT);
    fakeSession.emitToolEnded('call-1');
    await waitFor(
      async () => {
        const readback = await readOwnerRecords(first.url, workerSessionId);
        return (
          readback.records.length >= 8 &&
          readback.records.some(
            (record) => record.kind === 'tool' && payloadOf(record).stage === 'ended',
          ) &&
          readback.records.some((record) => record.kind === 'assistant')
        );
      },
      10_000,
      10,
    );
    const beforeFollow = await readOwnerRecords(first.url, workerSessionId);
    expect(beforeFollow.records).toHaveLength(8);
    expect(beforeFollow.latestGlobalSeq).toBe(8);
    assertContiguousUnique(beforeFollow.records);

    const ticket = await mintStreamTicket(first.url);
    const ownerStream = await openOwnerEventStream(first.url, workerSessionId, ticket, 0);
    try {
      await ownerStream.waitForGlobalSeq(beforeFollow.latestGlobalSeq);
      expect(ownerStream.records.map((record) => record.globalSeq)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8,
      ]);

      const inputResult = await relayOarWorkerInput(oar, workerSessionId, {
        text: FOLLOW_UP,
        clientMessageId: FOLLOW_UP_ID,
      });
      expect(inputResult).toEqual({ ok: true });
      await waitFor(
        () =>
          fakeSession.deliverCalls.some(
            (call) =>
              call.input === FOLLOW_UP &&
              call.inputId === runtimeInputIdForClientMessage(FOLLOW_UP_ID),
          ),
        10_000,
        5,
      );
      await waitFor(
        async () => {
          const readback = await readOwnerRecords(first.url, workerSessionId);
          return readback.records.some((record) => {
            const payload = payloadOf(record);
            return (
              record.kind === 'user' &&
              payload.control === 'steer' &&
              payload.inputId === runtimeInputIdForClientMessage(FOLLOW_UP_ID)
            );
          });
        },
        10_000,
        10,
      );
      await ownerStream.waitForGlobalSeq(11);

      fakeSession.completeTurn();
      await waitFor(
        async () => (await readSession(first.url, workerSessionId)).status === 'completed',
        10_000,
        10,
      );
      finalReadback = await readOwnerRecords(first.url, workerSessionId);
      expect(finalReadback.latestGlobalSeq).toBe(13);
      expect(finalReadback.records).toHaveLength(13);
      assertContiguousUnique(finalReadback.records);

      await ownerStream.waitForGlobalSeq(finalReadback.latestGlobalSeq);
      expect(ownerStream.records).toEqual(finalReadback.records);
      assertContiguousUnique(ownerStream.records);
    } finally {
      await ownerStream.close();
    }

    expect(fakeSession.promptCalls).toEqual([ROOT_PROMPT]);
    expect(fakeSession.deliverCalls).toEqual([
      { input: FOLLOW_UP, inputId: runtimeInputIdForClientMessage(FOLLOW_UP_ID) },
    ]);
    expect(fakeSession.disposed).toBe(true);

    const sessionAfterCompletion = await readSession(first.url, workerSessionId);
    expect(sessionAfterCompletion).toMatchObject({
      status: 'completed',
      runtimeSessionId: RUNTIME_SESSION_ID,
    });

    const kinds = finalReadback.records.map((record) => record.kind);
    expect(kinds).toEqual([
      'lifecycle',
      'lifecycle',
      'user',
      'lifecycle',
      'tool',
      'thinking',
      'assistant',
      'tool',
      'user',
      'user',
      'lifecycle',
      'lifecycle',
      'lifecycle',
    ]);
    const payloads = finalReadback.records.map(payloadOf);
    expect(payloads[0]).toMatchObject({ event: 'open_requested', placement: 'auto' });
    expect(payloads[1]).toMatchObject({ event: 'opened', placement: 'isolated' });
    expect(payloads[2]).toMatchObject({ control: 'prompt', input: ROOT_PROMPT });
    expect(payloads[3]).toMatchObject({ event: 'control_accepted' });
    expect(payloads[4]).toMatchObject({ stage: 'started', callId: 'call-1', tool: 'shell' });
    expect(payloads[5]).toMatchObject({ content: { kind: 'text', text: THINKING_TEXT } });
    expect(payloads[6]).toMatchObject({ text: ASSISTANT_TEXT });
    expect(payloads[7]).toMatchObject({ stage: 'ended', callId: 'call-1', result: 'ok' });
    expect(payloads[8]).toMatchObject({ text: FOLLOW_UP, clientMessageId: FOLLOW_UP_ID });
    expect(payloads[9]).toMatchObject({
      control: 'steer',
      input: FOLLOW_UP,
      inputId: runtimeInputIdForClientMessage(FOLLOW_UP_ID),
    });
    expect(payloads[10]).toMatchObject({ event: 'control_accepted' });
    expect(payloads[11]).toMatchObject({
      event: 'input_delivery',
      clientMessageId: FOLLOW_UP_ID,
    });
    expect(payloads[12]).toMatchObject({ event: 'turn_ended', outcome: 'completed' });
  } finally {
    fakeSession.completeTurn();
    await stream.dispose();
    await first.close();
  }

  const second = await bootRealServer({
    providerBaseUrl: 'http://127.0.0.1:9',
    bare: true,
    dbPath,
    homeDir,
  });
  try {
    expect(second.teamId).toBe(first.teamId);
    const restartedReadback = await readOwnerRecords(second.url, workerSessionId);
    expect(restartedReadback.records).toEqual(finalReadback.records);
    expect(restartedReadback.latestGlobalSeq).toBe(finalReadback.latestGlobalSeq);
    assertContiguousUnique(restartedReadback.records);

    const restartedSession = await readSession(second.url, workerSessionId);
    expect(restartedSession).toMatchObject({
      status: 'completed',
      runtimeSessionId: RUNTIME_SESSION_ID,
    });

    const replayTicket = await mintStreamTicket(second.url);
    const replay = await openOwnerEventStream(second.url, workerSessionId, replayTicket, 0);
    try {
      await replay.waitForGlobalSeq(restartedReadback.latestGlobalSeq);
      expect(replay.records).toEqual(finalReadback.records);
      assertContiguousUnique(replay.records);
    } finally {
      await replay.close();
    }

    const machineAfterRestart = new MachineClient({
      serverUrl: second.url,
      getToken: () => enrolled.token,
    });
    await expect(
      machineAfterRestart.appendOarSessionRecords(workerSessionId, {
        sessionId: workerSessionId,
        runEpoch: finalReadback.records[0]?.runEpoch ?? 1,
        records: recordInputs(finalReadback.records.slice(0, 2)),
      }),
    ).rejects.toMatchObject({ status: 409 });

    const afterDuplicate = await readOwnerRecords(second.url, workerSessionId);
    expect(afterDuplicate.records).toEqual(finalReadback.records);
  } finally {
    await second.close();
  }
});
