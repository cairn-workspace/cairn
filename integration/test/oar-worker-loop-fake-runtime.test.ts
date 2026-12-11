import { join } from 'node:path';
import type { StreamAppendRequest, StreamAppendResponse, StreamRecord } from '@cairn/shared';
import {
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
} from '../../apps/daemon/src/runtime/oar/worker-adapter.js';
import {
  type OarWorkerMachineStreamClient,
  startOarWorkerMachineStream,
} from '../../apps/daemon/src/runtime/oar/worker-stream.js';
import { makeTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { bootRealServer, type RealServer, waitFor } from './helpers.js';

const ROOT_PROMPT = 'Inspect the repository';
const FOLLOW_UP = 'Continue with the tests';
const RUNTIME_SESSION_ID = 'fake-runtime-session-1';

type RawEvent = Parameters<Parameters<OarRuntimeSession['rawEvents']>[0]>[0];
type RequestRecord = Extract<RawEvent, { kind: 'request' }>;
type ResponseRecord = Extract<RawEvent, { kind: 'response' }>;
type FrameRecord = Extract<RawEvent, { kind: 'frame' }>;
type ControlOutcome = Awaited<ReturnType<OarRuntimeSession['prompt']>>;
type SessionOptions = Parameters<OarRuntimeClient['openSession']>[1];

class MockOarSession implements OarRuntimeSession {
  readonly id = RUNTIME_SESSION_ID;
  readonly promptCalls: string[] = [];
  readonly deliverCalls: Array<{ input: string; inputId: string }> = [];
  readonly log: RawEvent[] = [];
  disposed = false;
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
    const response = this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(
    input: string,
    options?: Parameters<OarRuntimeSession['deliver']>[1],
  ): Promise<Awaited<ReturnType<OarRuntimeSession['deliver']>>> {
    const inputId = options?.inputId ?? `deliver-${this.promptCalls.length + 1}`;
    this.deliverCalls.push({ input, inputId });
    const request = this.request(`steer-${this.promptCalls.length}`, 'toRuntime', {
      kind: 'steer',
      input,
      inputId,
    });
    const response = this.respond(request.id, { kind: 'accepted' });
    return {
      landed: 'steered',
      inputId,
      result: { kind: 'accepted', seq: request.seq, requestId: request.id, request, response },
    };
  }

  completeTurn(): void {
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

  private frame(events: FrameRecord['body']['events']): FrameRecord {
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

async function postJson(
  serverUrl: string,
  path: string,
  body: unknown,
  token?: string,
): Promise<Response> {
  return fetch(`${serverUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
}

async function enrollRunner(server: RealServer): Promise<{ machineId: string; token: string }> {
  const response = await postJson(
    server.url,
    '/api/machine/enroll',
    {
      teamId: server.teamId,
      name: 'oar-fake-runtime-runner',
      cliVersion: '0.0.0-test',
      capabilities: { mcpServers: [], skills: [], runnerProtocolVersion: RUNNER_PROTOCOL_VERSION },
    },
    server.apiKey,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as { machineId: string; token: string };
}

function createMachineBoundary(serverUrl: string, token: string) {
  const machineClient = new MachineClient({
    serverUrl,
    getToken: () => token,
  });
  const appendAttempts: StreamAppendRequest[] = [];
  const appendResponses: StreamAppendResponse[] = [];
  let dropFirstAppendResponse = true;
  const client: OarWorkerMachineStreamClient = {
    stream: (signal, onEvent, onConnected) => machineClient.stream(signal, onEvent, onConnected),
    appendOarSessionRecords: async (sessionId, body) => {
      appendAttempts.push(structuredClone(body));
      const response = await machineClient.appendOarSessionRecords(sessionId, body);
      if (dropFirstAppendResponse) {
        dropFirstAppendResponse = false;
        throw new TypeError('injected loss of the first successful append response');
      }
      appendResponses.push(response);
      return response;
    },
    reportOarSessionStatus: (sessionId, body) =>
      machineClient.reportOarSessionStatus(sessionId, body),
  };
  return { client, appendAttempts, appendResponses };
}

async function readOwnerEvents(
  serverUrl: string,
  sessionId: string,
  throughGlobalSeq: number,
  timeoutMs = 5_000,
  opts: { afterSeq?: number; onOpen?: () => void } = {},
): Promise<StreamRecord[]> {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort(new Error(`timed out waiting for owner events through ${throughGlobalSeq}`));
  }, timeoutMs);
  const records: StreamRecord[] = [];
  try {
    const afterSeq = opts.afterSeq ?? 0;
    const response = await fetch(
      `${serverUrl}/api/oar/sessions/${sessionId}/events?afterSeq=${afterSeq}`,
      {
        signal: controller.signal,
      },
    );
    expect(response.status).toBe(200);
    if (!response.body) throw new Error('owner events response has no body');
    opts.onOpen?.();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffered = '';
    while (!records.some((record) => record.globalSeq === throughGlobalSeq)) {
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
    }
    if (!records.some((record) => record.globalSeq === throughGlobalSeq)) {
      throw new Error(`owner events closed before globalSeq ${throughGlobalSeq}`);
    }
    return records;
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
}

async function readOwnerRecords(serverUrl: string, sessionId: string) {
  const response = await fetch(
    `${serverUrl}/api/oar/sessions/${sessionId}/records?viewKind=worker&limit=1000`,
  );
  expect(response.status).toBe(200);
  return streamReadResponseSchema.parse(await response.json());
}

function recordInputs(records: readonly StreamRecord[]): StreamAppendRequest['records'] {
  return records.map(({ oarSeq, at, kind, payload }) => ({ oarSeq, at, kind, payload }));
}

function payloads(records: readonly StreamRecord[]): Array<Record<string, unknown>> {
  return records.map((record) => record.payload as Record<string, unknown>);
}

test('owner dispatch reaches the daemon worker loop over machine SSE and fake runtime records land exactly once', async () => {
  const server = await bootRealServer({
    providerBaseUrl: 'http://127.0.0.1:9',
    bare: true,
  });
  const enrolled = await enrollRunner(server);
  const fakeSession = new MockOarSession();
  const fakeRuntime = createFakeRuntimeClient(fakeSession);
  const boundary = createMachineBoundary(server.url, enrolled.token);
  let connected!: () => void;
  const connectedPromise = new Promise<void>((resolve) => {
    connected = resolve;
  });
  const stream = startOarWorkerMachineStream({
    client: boundary.client,
    signal: new AbortController().signal,
    sleep: async () => {},
    initialBackoffMs: 1,
    maxBackoffMs: 1,
    onConnected: connected,
    runSession: (input, options) => runOarWorkerSession({ ...input, cwd: '/tmp/project' }, options),
    adapter: {
      createClient: () => fakeRuntime.client,
      retryBaseMs: 1,
      retryMaxMs: 1,
      sleep: async () => {},
    },
  });

  try {
    await connectedPromise;
    await waitFor(() => server.svc.machineHub?.isConnected(enrolled.machineId) === true, 5_000, 5);

    const dispatchResponse = await postJson(server.url, '/api/oar/worker-sessions', {
      machineId: enrolled.machineId,
      prompt: ROOT_PROMPT,
      clientMessageId: 'owner-dispatch-1',
    });
    expect(dispatchResponse.status).toBe(200);
    const dispatch = (await dispatchResponse.json()) as {
      workerSessionId: string;
      machineId: string;
      status: string;
    };
    expect(dispatch).toMatchObject({
      machineId: enrolled.machineId,
      status: 'opening',
    });

    await waitFor(() => fakeSession.promptCalls.includes(ROOT_PROMPT), 5_000, 5);
    expect(fakeRuntime.openedOptions).toHaveLength(1);
    expect(fakeRuntime.openedOptions[0]).toMatchObject({ cwd: '/tmp/project' });
    expect(
      Object.keys(fakeRuntime.openedOptions[0] ?? {}).every(
        (key) => key === 'cwd' || key === 'env',
      ),
    ).toBe(true);
    for (const value of Object.values(fakeRuntime.openedOptions[0]?.env ?? {})) {
      expect(value).toBeNull();
    }

    const inputResponse = await postJson(
      server.url,
      `/api/oar/sessions/${dispatch.workerSessionId}/input`,
      { text: FOLLOW_UP, clientMessageId: 'owner-follow-up-1' },
    );
    expect(inputResponse.status).toBe(200);
    expect(await inputResponse.json()).toEqual({ ok: true });
    await waitFor(
      () => fakeSession.deliverCalls.some((call) => call.input === FOLLOW_UP),
      5_000,
      5,
    );
    expect(fakeSession.deliverCalls.find((call) => call.input === FOLLOW_UP)?.inputId).toBe(
      'owner-follow-up-1',
    );

    fakeSession.completeTurn();
    await waitFor(
      async () => {
        const response = await fetch(`${server.url}/api/oar/sessions/${dispatch.workerSessionId}`);
        if (response.status !== 200) return false;
        const body = (await response.json()) as { session: { status: string } };
        return body.session.status === 'completed';
      },
      5_000,
      5,
    );

    const sessionResponse = await fetch(
      `${server.url}/api/oar/sessions/${dispatch.workerSessionId}`,
    );
    expect(sessionResponse.status).toBe(200);
    const sessionBody = (await sessionResponse.json()) as {
      session: {
        status: string;
        runtimeSessionId: string | null;
        closedAt: number | null;
      };
    };
    expect(sessionBody.session).toMatchObject({
      status: 'completed',
      runtimeSessionId: RUNTIME_SESSION_ID,
    });
    expect(sessionBody.session.closedAt).toEqual(expect.any(Number));

    expect(boundary.appendAttempts.length).toBeGreaterThanOrEqual(2);
    expect(boundary.appendAttempts[0]?.records.map((record) => record.oarSeq)).toEqual([0, 1]);
    expect(boundary.appendAttempts[1]?.records.map((record) => record.oarSeq)).toEqual([0, 1]);
    expect(boundary.appendResponses[0]).toMatchObject({ accepted: 0, duplicates: 2 });

    const recordsResponse = await fetch(
      `${server.url}/api/oar/sessions/${dispatch.workerSessionId}/records?viewKind=worker&limit=1000`,
    );
    expect(recordsResponse.status).toBe(200);
    const readback = streamReadResponseSchema.parse(await recordsResponse.json());
    expect(readback.records.map((record) => record.oarSeq)).toEqual(
      readback.records.map((_, index) => index),
    );
    expect(readback.records.map((record) => record.globalSeq)).toEqual(
      readback.records.map((_, index) => index + 1),
    );
    expect(new Set(readback.records.map((record) => record.globalSeq)).size).toBe(
      readback.records.length,
    );
    expect(readback.records).toHaveLength(8);
    expect(readback.records.map((record) => record.kind)).toEqual([
      'lifecycle',
      'lifecycle',
      'user',
      'lifecycle',
      'user',
      'user',
      'lifecycle',
      'lifecycle',
    ]);
    const recordPayloads = payloads(readback.records);
    expect(recordPayloads[2]).toMatchObject({ control: 'prompt', input: ROOT_PROMPT });
    expect(recordPayloads[4]).toMatchObject({
      text: FOLLOW_UP,
      clientMessageId: 'owner-follow-up-1',
    });
    expect(recordPayloads[5]).toMatchObject({
      control: 'steer',
      input: FOLLOW_UP,
      inputId: 'owner-follow-up-1',
    });
    expect(recordPayloads[7]).toMatchObject({ event: 'turn_ended', outcome: 'completed' });

    const eventRecords = await readOwnerEvents(
      server.url,
      dispatch.workerSessionId,
      readback.latestGlobalSeq,
    );
    expect(eventRecords.map((record) => record.globalSeq)).toEqual(
      readback.records.map((record) => record.globalSeq),
    );
    expect(new Set(eventRecords.map((record) => record.globalSeq)).size).toBe(
      readback.records.length,
    );
    expect(fakeSession.disposed).toBe(true);
  } finally {
    fakeSession.completeTurn();
    await stream.dispose();
    await server.close();
  }
});

test('owner records and replay/live SSE survive a server restart without machine reconnect or resume', async () => {
  const durableRoot = makeTestTempDir('it-oar-restart-');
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
  const boundary = createMachineBoundary(first.url, enrolled.token);
  let connected!: () => void;
  const connectedPromise = new Promise<void>((resolve) => {
    connected = resolve;
  });
  const stream = startOarWorkerMachineStream({
    client: boundary.client,
    signal: new AbortController().signal,
    sleep: async () => {},
    initialBackoffMs: 1,
    maxBackoffMs: 1,
    onConnected: connected,
    runSession: (input, options) => runOarWorkerSession({ ...input, cwd: '/tmp/project' }, options),
    adapter: {
      createClient: () => fakeRuntime.client,
      retryBaseMs: 1,
      retryMaxMs: 1,
      sleep: async () => {},
    },
  });
  let workerSessionId!: string;
  let beforeRestart!: Awaited<ReturnType<typeof readOwnerRecords>>;

  try {
    await connectedPromise;
    await waitFor(() => first.svc.machineHub?.isConnected(enrolled.machineId) === true, 5_000, 5);

    const dispatchResponse = await postJson(first.url, '/api/oar/worker-sessions', {
      machineId: enrolled.machineId,
      prompt: ROOT_PROMPT,
      clientMessageId: 'owner-dispatch-restart-1',
    });
    expect(dispatchResponse.status).toBe(200);
    const dispatch = (await dispatchResponse.json()) as { workerSessionId: string };
    workerSessionId = dispatch.workerSessionId;
    await waitFor(() => fakeSession.promptCalls.includes(ROOT_PROMPT), 5_000, 5);

    const inputResponse = await postJson(first.url, `/api/oar/sessions/${workerSessionId}/input`, {
      text: FOLLOW_UP,
      clientMessageId: 'owner-follow-up-restart-1',
    });
    expect(inputResponse.status).toBe(200);
    await waitFor(
      () => fakeSession.deliverCalls.some((call) => call.input === FOLLOW_UP),
      5_000,
      5,
    );
    expect(fakeSession.deliverCalls.find((call) => call.input === FOLLOW_UP)?.inputId).toBe(
      'owner-follow-up-restart-1',
    );
    fakeSession.completeTurn();
    await waitFor(
      async () => {
        const response = await fetch(`${first.url}/api/oar/sessions/${workerSessionId}`);
        if (response.status !== 200) return false;
        const body = (await response.json()) as { session: { status: string } };
        return body.session.status === 'completed';
      },
      5_000,
      5,
    );
    beforeRestart = await readOwnerRecords(first.url, workerSessionId);
    expect(beforeRestart.records).toHaveLength(8);
    expect(beforeRestart.latestGlobalSeq).toBe(8);
  } finally {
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
    const sessionResponse = await fetch(`${second.url}/api/oar/sessions/${workerSessionId}`);
    expect(sessionResponse.status).toBe(200);
    const sessionBody = (await sessionResponse.json()) as {
      session: { status: string; runtimeSessionId: string | null };
    };
    expect(sessionBody.session).toMatchObject({
      status: 'completed',
      runtimeSessionId: RUNTIME_SESSION_ID,
    });

    const restartedReadback = await readOwnerRecords(second.url, workerSessionId);
    expect(restartedReadback.records).toEqual(beforeRestart.records);
    expect(restartedReadback.latestGlobalSeq).toBe(beforeRestart.latestGlobalSeq);

    const replayedRecords = await readOwnerEvents(
      second.url,
      workerSessionId,
      beforeRestart.latestGlobalSeq,
    );
    expect(replayedRecords).toEqual(beforeRestart.records);

    const machineAfterRestart = new MachineClient({
      serverUrl: second.url,
      getToken: () => enrolled.token,
    });
    const duplicateResponse = await machineAfterRestart.appendOarSessionRecords(workerSessionId, {
      sessionId: workerSessionId,
      runEpoch: beforeRestart.records[0]?.runEpoch ?? 1,
      records: recordInputs(beforeRestart.records.slice(0, 2)),
    });
    expect(duplicateResponse).toMatchObject({
      accepted: 0,
      duplicates: 2,
      lastGlobalSeq: beforeRestart.latestGlobalSeq,
    });

    let open!: () => void;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    const nextGlobalSeq = beforeRestart.latestGlobalSeq + 1;
    const liveEvents = readOwnerEvents(second.url, workerSessionId, nextGlobalSeq, 5_000, {
      afterSeq: beforeRestart.latestGlobalSeq,
      onOpen: open,
    });
    await opened;
    const nextOarSeq = Math.max(...beforeRestart.records.map((record) => record.oarSeq)) + 1;
    const appendResponse = await machineAfterRestart.appendOarSessionRecords(workerSessionId, {
      sessionId: workerSessionId,
      runEpoch: beforeRestart.records[0]?.runEpoch ?? 1,
      records: [
        {
          oarSeq: nextOarSeq,
          at: 2_000,
          kind: 'lifecycle',
          payload: { event: 'post_restart_probe' },
        },
      ],
    });
    expect(appendResponse).toMatchObject({
      accepted: 1,
      duplicates: 0,
      lastGlobalSeq: nextGlobalSeq,
    });
    const liveRecords = await liveEvents;
    expect(liveRecords.map((record) => record.globalSeq)).toEqual([nextGlobalSeq]);
    expect(liveRecords[0]?.payload).toMatchObject({ event: 'post_restart_probe' });

    const finalReadback = await readOwnerRecords(second.url, workerSessionId);
    expect(finalReadback.records.slice(0, -1)).toEqual(beforeRestart.records);
    expect(finalReadback.records).toHaveLength(beforeRestart.records.length + 1);
    expect(finalReadback.records.map((record) => record.globalSeq)).toEqual(
      finalReadback.records.map((_, index) => index + 1),
    );
    expect(new Set(finalReadback.records.map((record) => record.globalSeq)).size).toBe(
      finalReadback.records.length,
    );
  } finally {
    await second.close();
  }
});
