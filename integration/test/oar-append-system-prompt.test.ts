import { REPLY_UI_VS_HTML_PROMPT, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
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
import { project } from '../../apps/server/src/db/schema.js';
import { buildWorkerHelperInstructions } from '../../apps/server/src/services/oar/hierarchical-workers.js';
import { buildOarAppendSystemPrompt } from '../../apps/server/src/services/oar/oar-control-plane-hooks.js';
import { WORKER_HAND_BACK_INSTRUCTIONS } from '../../apps/server/src/services/oar/worker-hand-back.js';
import { bootRealServer, type RealServer, waitFor } from './helpers.js';

const ROOT_PROMPT = 'Inspect the repository';
const RUNTIME_SESSION_ID = 'fake-append-system-prompt-runtime';

type RawEvent = Parameters<Parameters<OarRuntimeSession['rawEvents']>[0]>[0];
type RequestRecord = Extract<RawEvent, { kind: 'request' }>;
type ResponseRecord = Extract<RawEvent, { kind: 'response' }>;
type FrameRecord = Extract<RawEvent, { kind: 'frame' }>;
type ControlOutcome = Awaited<ReturnType<OarRuntimeSession['prompt']>>;
type SessionOptions = Parameters<OarRuntimeClient['openSession']>[1];

/** Fake runtime that completes the root turn so the worker session settles normally. */
class MockOarSession implements OarRuntimeSession {
  readonly id = RUNTIME_SESSION_ID;
  readonly promptCalls: string[] = [];
  readonly log: RawEvent[] = [];
  disposed = false;
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor() {
    const open = this.request('open-1', 'toRuntime', { kind: 'open', placement: 'auto' });
    this.respond(open.id, { kind: 'opened', placement: 'isolated' });
  }

  rawEvents(observer: (record: RawEvent) => void, cursor?: { afterSeq?: number }): () => void {
    this.observer = observer;
    if (cursor?.afterSeq !== undefined) {
      for (const record of this.log) {
        if (record.seq > cursor.afterSeq) observer(record);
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
    this.respond(request.id, { kind: 'accepted' });
    this.frame([
      { kind: 'text_delta', text: 'done', messageId: 'message-1' },
      { kind: 'turn_ended', outcome: { kind: 'completed' } },
    ]);
    return { kind: 'accepted' };
  }

  async deliver(input: string): Promise<Awaited<ReturnType<OarRuntimeSession['deliver']>>> {
    const outcome = await this.prompt(input);
    return outcome.kind === 'rejected'
      ? {
          landed: 'rejected',
          inputId: 'deliver-1',
          code: outcome.code,
          reason: outcome.reason,
        }
      : { landed: 'prompted', inputId: 'deliver-1', result: outcome };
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
      name: 'oar-append-system-prompt-runner',
      cliVersion: '0.0.0-test',
      capabilities: { mcpServers: [], skills: [], runnerProtocolVersion: RUNNER_PROTOCOL_VERSION },
    }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { machineId: string; token: string };
}

async function postJson(serverUrl: string, path: string, body: unknown): Promise<Response> {
  return fetch(`${serverUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('server dispatch keeps appendSystemPrompt across machine SSE and the daemon forwards it to openSession', async () => {
  const server = await bootRealServer({ providerBaseUrl: 'http://127.0.0.1:9', bare: true });
  const enrolled = await enrollRunner(server);
  const projectId = 'project-append-system-prompt';
  const instructions = 'Always run the focused test before committing.';
  server.db
    .insert(project)
    .values({ id: projectId, name: 'Append Prompt', teamId: server.teamId, instructions })
    .run();
  const baseAppend = buildOarAppendSystemPrompt(server.db, {
    teamId: server.teamId,
    agentId: null,
    projectId,
  }).appendSystemPrompt;
  if (baseAppend === null)
    throw new Error('expected project instructions to produce an append prompt');
  expect(baseAppend).toContain(instructions);
  const expected = `${baseAppend}\n\n${buildWorkerHelperInstructions('inherit')}\n\n${WORKER_HAND_BACK_INSTRUCTIONS}\n\n${REPLY_UI_VS_HTML_PROMPT}`;

  const fakeSession = new MockOarSession();
  const fakeRuntime = createFakeRuntimeClient(fakeSession);
  let connected!: () => void;
  const connectedPromise = new Promise<void>((resolve) => {
    connected = resolve;
  });
  const stream = startOarWorkerMachineStream({
    client: machineBoundary(server.url, enrolled.token),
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
    await waitFor(() => server.svc.machineHub?.isConnected(enrolled.machineId) === true, 10_000, 5);

    const dispatchResponse = await postJson(server.url, '/api/oar/worker-sessions', {
      machineId: enrolled.machineId,
      prompt: ROOT_PROMPT,
      clientMessageId: 'owner-dispatch-append-1',
      projectId,
    });
    expect(dispatchResponse.status).toBe(200);

    await waitFor(() => fakeSession.promptCalls.includes(ROOT_PROMPT), 10_000, 5);

    expect(fakeRuntime.openedOptions).toHaveLength(1);
    expect(fakeRuntime.openedOptions[0]).toMatchObject({
      cwd: '/tmp/project',
      appendSystemPrompt: expected,
    });
    expect(fakeRuntime.openedOptions[0]).not.toHaveProperty('systemPrompt');
    // OAR vNext keeps a completed worker session warm-idle for follow-ups; the
    // keepalive TTL disposes it later, so it is still live at this point.
    expect(fakeSession.disposed).toBe(false);
  } finally {
    await stream.dispose();
    await server.close();
  }
});
