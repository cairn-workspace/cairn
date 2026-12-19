import { existsSync, readdirSync } from 'node:fs';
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
import type { StreamAppendRequest, StreamAppendResponse } from '@cairn/shared';
import { expect, test } from 'vitest';
import { buildOarWorkerRuntime } from '../src/cli.js';
import type { OarRuntimeClient, OarRuntimeSession } from '../src/runtime/oar/worker-adapter.js';
import { testTempDir } from './test-temp-dir.js';

class ScriptedSession implements OarRuntimeSession {
  private observer: ((record: RawEvent) => void) | undefined;
  private seq = 0;
  constructor(readonly id: string) {}

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      this.observer = undefined;
    };
  }

  get attached(): boolean {
    return this.observer !== undefined;
  }

  say(text: string): void {
    this.frame([{ kind: 'text_delta', text }]);
  }

  finish(): void {
    this.frame([{ kind: 'turn_ended', outcome: { kind: 'completed' } }]);
  }

  private frame(events: Frame['body']['events']): void {
    this.observer?.({
      sessionId: this.id,
      agentPath: [],
      seq: this.seq++,
      receivedAt: this.seq,
      kind: 'frame',
      body: { type: 'fake/frame', native: {}, events },
    });
  }

  async prompt(): Promise<ControlOutcome> {
    const request: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.seq++,
      receivedAt: 1,
      kind: 'request',
      id: 'prompt-1',
      direction: 'toRuntime',
      body: { kind: 'prompt', input: 'go' },
    };
    const response: ResponseRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.seq++,
      receivedAt: 1,
      kind: 'response',
      requestId: request.id,
      body: { kind: 'accepted' },
    };
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async deliver(_input: string, options?: DeliverOptions): Promise<DeliverResult> {
    return { landed: 'prompted', inputId: options?.inputId ?? 'in-1', result: await this.prompt() };
  }

  async abort(): Promise<ControlOutcome> {
    return this.prompt();
  }

  async dispose(): Promise<void> {}
}

class FakeServer {
  online = true;
  readonly texts: string[] = [];
  readonly refusals: string[] = [];
  private readonly seen = new Map<number, string>();
  private cursor = -1;
  private globalSeq: number;

  constructor(serverOwnedBefore = 0) {
    this.globalSeq = serverOwnedBefore;
  }

  readonly append = async (request: StreamAppendRequest): Promise<StreamAppendResponse> => {
    if (!this.online) throw new Error('server unreachable');
    let accepted = 0;
    for (const record of request.records) {
      const fingerprint = JSON.stringify([record.at, record.kind, record.payload]);
      if (record.oarSeq <= this.cursor) {
        if (this.seen.get(record.oarSeq) !== fingerprint) {
          this.refusals.push(`conflict at oarSeq ${record.oarSeq}`);
          throw Object.assign(new Error('stream sequence conflict'), { status: 409 });
        }
        continue;
      }
      if (record.oarSeq !== this.cursor + 1) {
        this.refusals.push(`gap: expected ${this.cursor + 1}, got ${record.oarSeq}`);
        throw Object.assign(new Error('stream sequence gap'), { status: 409 });
      }
      this.seen.set(record.oarSeq, fingerprint);
      this.cursor = record.oarSeq;
      this.globalSeq += 1;
      accepted += 1;
      const text = (record.payload as { text?: unknown }).text;
      if (record.kind === 'assistant' && typeof text === 'string') this.texts.push(text);
    }
    return {
      sessionId: request.sessionId,
      runEpoch: request.runEpoch,
      accepted,
      duplicates: request.records.length - accepted,
      lastGlobalSeq: this.globalSeq,
    };
  };
}

const SESSION = 'session-spool';
const crashedRunnerStaysParked = () => new Promise<void>(() => {});

function startRunner(home: string, server: FakeServer, options: { batch?: number } = {}) {
  const worker = buildOarWorkerRuntime({
    home,
    runnerCommand: '/opt/cairn/cairn-runner',
    runnerArgs: ['mcp-bridge'],
  });
  const session = new ScriptedSession('native-spool');
  const client: OarRuntimeClient = {
    probeInstallation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/opt/agy',
      version: '1.5.25',
    }),
    openSession: async () => session,
  };
  const reportStatus = async () => undefined;
  const run = worker.runSession(
    { sessionId: SESSION, runEpoch: 1, prompt: 'go', cwd: home, clientMessageId: 'c1' },
    {
      ...worker.adapter,
      createClient: () => client,
      append: server.append,
      reportStatus,
      retryBaseMs: 1,
      retryMaxMs: 1,
      ...(options.batch !== undefined ? { appendBatchSize: options.batch } : {}),
      sleep: crashedRunnerStaysParked,
    },
  );
  return { session, run };
}

async function until(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !condition(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(condition()).toBe(true);
}

function spoolFiles(home: string): string[] {
  const dir = join(home, 'oar', 'lifecycle');
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.includes('.unacked')) : [];
}

test('a runner restarted twice during a server outage delivers every event once, in order, with no 409', async () => {
  const home = testTempDir('oar-spool-restart-');
  const server = new FakeServer();

  const first = startRunner(home, server);
  await until(() => first.session.attached);
  first.session.say('e0');
  await until(() => server.texts.includes('e0'));
  server.online = false;
  first.session.say('e1');
  first.session.say('e2');
  await new Promise((r) => setTimeout(r, 30));

  const second = startRunner(home, server);
  await until(() => second.session.attached);
  second.session.say('e3');
  await new Promise((r) => setTimeout(r, 30));

  server.online = true;
  const third = startRunner(home, server);
  await until(() => third.session.attached);
  await until(() => server.texts.length >= 4 || server.refusals.length > 0);
  third.session.finish();
  await third.run;

  expect(server.refusals).toEqual([]);
  expect(server.texts).toEqual(['e0', 'e1', 'e2', 'e3']);
  expect(spoolFiles(home)).toEqual([]);
});

test('events produced before the first ack survive a restart', async () => {
  const home = testTempDir('oar-spool-first-ack-');
  const server = new FakeServer();
  server.online = false;

  const first = startRunner(home, server);
  await until(() => first.session.attached);
  first.session.say('early-0');
  first.session.say('early-1');
  await new Promise((r) => setTimeout(r, 30));

  server.online = true;
  const second = startRunner(home, server);
  await until(() => second.session.attached);
  await until(() => server.texts.length >= 2 || server.refusals.length > 0);
  second.session.finish();
  await second.run;

  expect(server.refusals).toEqual([]);
  expect(server.texts).toEqual(['early-0', 'early-1']);
});

test('records the server numbers differently from the runner are still all delivered after a restart', async () => {
  const home = testTempDir('oar-spool-global-seq-');
  const server = new FakeServer(1);

  const first = startRunner(home, server, { batch: 1 });
  await until(() => first.session.attached);
  first.session.say('g0');
  await until(() => server.texts.includes('g0'));
  server.online = false;
  first.session.say('g1');
  first.session.say('g2');
  await new Promise((r) => setTimeout(r, 30));

  server.online = true;
  const second = startRunner(home, server);
  await until(() => second.session.attached);
  await until(() => server.texts.length >= 3 || server.refusals.length > 0);
  second.session.finish();
  await second.run;

  expect(server.refusals).toEqual([]);
  expect(server.texts).toEqual(['g0', 'g1', 'g2']);
});

test('a final status the server refuses for good removes the spool', async () => {
  const home = testTempDir('oar-spool-refused-final-');
  const server = new FakeServer();
  server.online = false;
  const worker = buildOarWorkerRuntime({ home, runnerCommand: '/x', runnerArgs: [] });
  const session = new ScriptedSession('native-spool');
  const client: OarRuntimeClient = {
    probeInstallation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/opt/agy',
      version: '1.5.25',
    }),
    openSession: async () => session,
  };
  const run = worker.runSession(
    { sessionId: SESSION, runEpoch: 1, prompt: 'go', cwd: home, clientMessageId: 'c1' },
    {
      ...worker.adapter,
      createClient: () => client,
      append: async () => {
        throw Object.assign(new Error('session closed'), { status: 404 });
      },
      reportStatus: async (input) => {
        if (
          input.status === 'completed' ||
          input.status === 'failed' ||
          input.status === 'disposed'
        ) {
          throw Object.assign(new Error('session closed'), { status: 404 });
        }
      },
    },
  );
  await until(() => session.attached);
  session.say('never lands');
  session.finish();
  await run.catch(() => undefined);

  expect(spoolFiles(home)).toEqual([]);
});
