import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AskUserQuestion, StreamReadResponse, StreamRecord } from '@cairn/shared';
import {
  oarWorkerDispatchResponseSchema,
  RUNNER_PROTOCOL_VERSION,
  streamReadResponseSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { MachineClient } from '../../apps/daemon/src/machine-client.js';
import type { OarStreamRecordPart } from '../../apps/daemon/src/runtime/oar/stream-mapper.js';
import type {
  OarRuntimeClient,
  OarRuntimeSession,
  OarWorkerAdapterOptions,
  OarWorkerRunResult,
} from '../../apps/daemon/src/runtime/oar/worker-adapter.js';
import {
  createOarWorkerLifecycle,
  mapOarRawEvent,
  OarStreamRecordPump,
} from '../../apps/daemon/src/runtime/oar/worker-adapter.js';
import type {
  OarBufferedRecord,
  OarWorkerLifecycle,
  WorkerLifecycleClock,
  WorkerLifecycleTimer,
  WorkerPersistedState,
  WorkerResumeResult,
} from '../../apps/daemon/src/runtime/oar/worker-lifecycle.js';
import type {
  OarWorkerMachineStreamClient,
  OarWorkerSessionRunner,
} from '../../apps/daemon/src/runtime/oar/worker-stream.js';
import { startOarWorkerMachineStream } from '../../apps/daemon/src/runtime/oar/worker-stream.js';
import type { AppContext } from '../../apps/server/src/context.js';
import { openDbWithHandle } from '../../apps/server/src/db/client.js';
import { chiefMessage, notification } from '../../apps/server/src/db/schema.js';
import { createEphemeralSecretBox } from '../../apps/server/src/lib/secret-box.js';
import { oarWorkerDispatchOf } from '../../apps/server/src/routes-oar-streams.js';
import {
  encryptBackupPayload,
  unpackTarGz,
} from '../../apps/server/src/services/backup-archive.js';
import {
  createBackupService,
  restoreBackupArchiveToDir,
} from '../../apps/server/src/services/backup-service.js';
import { askQuestionContentOf } from '../../apps/server/src/services/chief-question-store.js';
import {
  type ChiefToolCtx,
  type ChiefToolDeps,
  executeChiefTool,
} from '../../apps/server/src/services/chief-tools.js';
import { OarStreamStore } from '../../apps/server/src/services/oar-stream-store.js';
import type { OarWorkerDispatchDeps } from '../../apps/server/src/services/oar-worker-dispatch.js';
import { makeTestTempDir } from '../../scripts/test-tmpdir.mjs';
import { bootRealServer, type RealServer, waitFor } from './helpers.js';

const ROOT_PROMPT = 'Inspect the repository';
const FOLLOW_UP = 'Continue with the tests after re-entry';
const QUESTION_ANSWER = 'Use the release branch';
const DISPATCH_ID = 'owner-dispatch-vnext-1';
const ANSWER_ID = 'owner-answer-vnext-1';
const QUESTION_ID = 'oar-live-question-vnext-1';
const NATIVE_SESSION_ID = 'fake-native-vnext-lifecycle';
const WARM_IDLE_TTL_MS = 1_000;
const QUESTIONS: AskUserQuestion[] = [
  { header: 'Scope', question: 'Which branch should this run on?', options: [] },
];

type RawEvent = Parameters<Parameters<OarRuntimeSession['rawEvents']>[0]>[0];
type RequestRecord = Extract<RawEvent, { kind: 'request' }>;
type ResponseRecord = Extract<RawEvent, { kind: 'response' }>;
type FrameRecord = Extract<RawEvent, { kind: 'frame' }>;
type FrameEvents = FrameRecord['body']['events'];
type ControlOutcome = Awaited<ReturnType<OarRuntimeSession['prompt']>>;
type DeliverOptions = NonNullable<Parameters<OarRuntimeSession['deliver']>[1]>;
type DeliverResult = Awaited<ReturnType<OarRuntimeSession['deliver']>>;
type SessionOptions = Parameters<OarRuntimeClient['openSession']>[1];
type TerminalState = { status: 'completed' | 'failed'; error?: string };

/**
 * Conforming fake OAR runtime session: prompt() rejects `busy` while a turn runs,
 * deliver() carries a running follow-up as a steer, and dispose() is counted.
 */
class MockOarSession implements OarRuntimeSession {
  readonly id: string;
  readonly promptCalls: string[] = [];
  readonly deliverCalls: { input: string; inputId: string | undefined }[] = [];
  readonly log: RawEvent[] = [];
  disposed = false;
  disposeCalls = 0;
  private status: 'idle' | 'running' = 'idle';
  private observer: ((record: RawEvent) => void) | undefined;
  private nextSeq = 0;

  constructor(id: string) {
    this.id = id;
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
    const response = this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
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
    const request = this.request(`steer-${this.deliverCalls.length}`, 'toRuntime', {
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
    this.status = 'idle';
    this.frame([{ kind: 'turn_ended', outcome: { kind: 'completed' } }]);
  }

  async abort(): Promise<ControlOutcome> {
    const request = this.request('abort-1', 'toRuntime', { kind: 'abort' });
    const response = this.respond(request.id, { kind: 'accepted' });
    return { kind: 'accepted', seq: request.seq, requestId: request.id, request, response };
  }

  async dispose(): Promise<void> {
    this.disposeCalls += 1;
    this.disposed = true;
    this.observer = undefined;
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

function createFakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const clock: WorkerLifecycleClock = {
    now: () => now,
    setTimer(delayMs, callback): WorkerLifecycleTimer {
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
      name: 'oar-vnext-lifecycle-runner',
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

function chiefToolDeps(server: RealServer, oar: OarWorkerDispatchDeps): ChiefToolDeps {
  return {
    db: server.db,
    hub: server.svc.hub,
    machineHub: server.svc.machineHub,
    convHub: server.svc.convHub,
    box: createEphemeralSecretBox(),
    user: server.svc.user,
    reposDir: server.reposDir,
    attachmentsDir: server.attachmentsDir,
    skillsDir: server.skillsDir,
    oarWorkers: () => oar,
  };
}

function chiefToolCtx(server: RealServer): ChiefToolCtx {
  return {
    teamId: server.teamId,
    userId: server.svc.user.id,
    chiefId: 'chief-oar-vnext-lifecycle',
    threadId: 'thread-oar-vnext-lifecycle',
    chiefAgentId: null,
    conversationId: 'thread-oar-vnext-lifecycle',
  };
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

function payloadOf(record: StreamRecord): Record<string, unknown> {
  return record.payload as Record<string, unknown>;
}

function assertContiguousUnique(records: readonly StreamRecord[]): void {
  expect(records.map((record) => record.globalSeq)).toEqual(records.map((_, index) => index + 1));
  expect(new Set(records.map((record) => record.globalSeq)).size).toBe(records.length);
}

function terminalOf(record: RawEvent): TerminalState | undefined {
  if (record.kind === 'frame') {
    for (const event of record.body.events) {
      if (record.agentPath.length !== 0) continue;
      if (event.kind === 'turn_ended') {
        if (event.outcome.kind === 'completed') return { status: 'completed' };
        if (event.outcome.kind === 'aborted') {
          return { status: 'failed', error: 'the antigravity turn was aborted' };
        }
        return {
          status: 'failed',
          error: `${event.outcome.failure}: ${event.outcome.reason}`,
        };
      }
      if (event.kind === 'input_dropped') {
        return { status: 'failed', error: `the runtime dropped the input: ${event.reason}` };
      }
    }
    return undefined;
  }
  if (record.kind !== 'response') return undefined;
  if (record.body.kind === 'rejected') {
    return { status: 'failed', error: `${record.body.code}: ${record.body.reason}` };
  }
  if (record.body.kind === 'released') {
    return { status: 'failed', error: `the runtime released the session: ${record.body.reason}` };
  }
  if (record.body.kind === 'exited') {
    return { status: 'failed', error: `the runtime exited: ${record.body.code}` };
  }
  return undefined;
}

interface WorkerRuntimeState {
  lifecycle: OarWorkerLifecycle;
  pump: OarStreamRecordPump;
  session: MockOarSession;
  unsubscribe: (() => void) | undefined;
}

interface LifecycleWorkerControl {
  readonly done: Promise<OarWorkerRunResult>;
  currentSession(): MockOarSession;
  injectQuestion(input: {
    requestId: string;
    questions: readonly AskUserQuestion[];
  }): Promise<OarBufferedRecord>;
  warmIdleAndDispose(advanceMs: number): Promise<WorkerPersistedState>;
  resumeWithFollowUp(text: string): Promise<WorkerResumeResult>;
  complete(): void;
  /** Releases the runner on a failing assertion so the stream can shut down. */
  stop(): void;
}

function createLifecycleWorkerHarness(nativeSessionId: string) {
  const fakeClock = createFakeClock();
  const persisted: WorkerPersistedState[] = [];
  const reopened: MockOarSession[] = [];
  const inspect = { nativeSessionId, persisted, reopened };
  let control!: LifecycleWorkerControl;
  let ready!: (value: LifecycleWorkerControl) => void;
  const controlReady = new Promise<LifecycleWorkerControl>((resolve) => {
    ready = resolve;
  });

  const runSession: OarWorkerSessionRunner = async (
    event,
    options: OarWorkerAdapterOptions,
  ): Promise<OarWorkerRunResult> => {
    let resolveTerminal!: (state: TerminalState) => void;
    const terminal = new Promise<TerminalState>((resolve) => {
      resolveTerminal = resolve;
    });
    let terminalSeen = false;
    const signalTerminal = (state: TerminalState): void => {
      if (terminalSeen) return;
      terminalSeen = true;
      resolveTerminal(state);
    };

    const createClient = options.createClient;
    if (createClient === undefined) throw new Error('the lifecycle worker needs a runtime client');
    const client = createClient();
    const installation = await client.probeInstallation();
    if (installation.kind !== 'available') {
      throw new Error(`runtime unavailable: ${installation.kind}`);
    }
    const opened = (await client.openSession(installation, {
      cwd: event.cwd,
    })) as MockOarSession;

    const reopen = (persistedNativeId: string): MockOarSession => {
      if (persistedNativeId !== nativeSessionId) {
        throw new Error(`re-entry changed nativeSessionId: ${persistedNativeId}`);
      }
      const next = new MockOarSession(persistedNativeId);
      reopened.push(next);
      return next;
    };

    let currentLifecycle: OarWorkerLifecycle = createOarWorkerLifecycle(opened, {
      sessionId: event.sessionId,
      keepaliveTtlMs: WARM_IDLE_TTL_MS,
      clock: fakeClock.clock,
      persist: (state) => persisted.push(state),
      reopenSession: reopen,
    });

    const trackedAppend: OarWorkerAdapterOptions['append'] = async (input) => {
      const response = await options.append(input);
      currentLifecycle.ack(response.lastGlobalSeq);
      return response;
    };

    let state!: WorkerRuntimeState;

    const makePump = (runEpoch: number): OarStreamRecordPump =>
      new OarStreamRecordPump({
        sessionId: event.sessionId,
        runEpoch,
        append: trackedAppend,
        retryBaseMs: 1,
        retryMaxMs: 1,
        sleep: async () => {},
      });

    const onRecord = (record: RawEvent): void => {
      try {
        const parts = mapOarRawEvent(record);
        currentLifecycle.enqueue(parts);
        state.pump.enqueue(parts);
      } catch (error) {
        signalTerminal({
          status: 'failed',
          error: `stream mapping failed: ${error instanceof Error ? error.message : String(error)}`,
        });
        return;
      }
      const terminalState = terminalOf(record);
      if (terminalState !== undefined) signalTerminal(terminalState);
    };

    const subscribe = (session: MockOarSession): void => {
      state.unsubscribe?.();
      state.unsubscribe = session.rawEvents(onRecord, {
        sessionId: session.id,
        afterSeq: -1,
      });
    };

    state = {
      lifecycle: currentLifecycle,
      pump: makePump(event.runEpoch),
      session: opened,
      unsubscribe: undefined,
    };
    subscribe(opened);

    let stopInputs!: () => void;
    const inputsStopped = new Promise<void>((resolve) => {
      stopInputs = resolve;
    });

    let warmSnapshot: WorkerPersistedState | undefined;

    let resolveDone!: (result: OarWorkerRunResult) => void;
    const done = new Promise<OarWorkerRunResult>((resolve) => {
      resolveDone = resolve;
    });
    let doneResolved = false;
    const settleDone = (result: OarWorkerRunResult): OarWorkerRunResult => {
      if (!doneResolved) {
        doneResolved = true;
        resolveDone(result);
      }
      return result;
    };

    control = {
      get done() {
        return done;
      },
      currentSession: () => state.session,
      async injectQuestion(input) {
        const part: OarStreamRecordPart = {
          at: Date.now(),
          kind: 'question',
          payload: {
            requestId: input.requestId,
            kind: 'ask_user',
            questions: [...input.questions],
          },
        };
        const assigned = currentLifecycle.enqueue([part])[0];
        state.pump.enqueue([part]);
        await state.pump.waitForIdle();
        if (assigned === undefined)
          throw new Error('the question record was not assigned a sequence');
        return assigned;
      },
      async warmIdleAndDispose(advanceMs) {
        stopInputs();
        await state.pump.waitForIdle();
        state.lifecycle.enterWarmIdle();
        fakeClock.advance(advanceMs);
        await state.lifecycle.whenSettled();
        warmSnapshot = state.lifecycle.snapshot();
        return warmSnapshot;
      },
      async resumeWithFollowUp(text) {
        if (warmSnapshot === undefined)
          throw new Error('resume requires a persisted warm-idle state');
        const stale = new MockOarSession(nativeSessionId);
        const restored = createOarWorkerLifecycle(stale, {
          sessionId: event.sessionId,
          persistedState: warmSnapshot,
          initialState: 'disposed',
          clock: fakeClock.clock,
          persist: (state) => persisted.push(state),
          reopenSession: reopen,
        });
        const resumed = await restored.resume();
        const resumedSession = reopened.at(-1);
        if (resumedSession === undefined) throw new Error('resume did not reopen a session');
        currentLifecycle = restored;
        state.lifecycle = restored;
        state.session = resumedSession;
        state.pump = makePump(resumed.runEpoch);
        subscribe(resumedSession);
        const parts: OarStreamRecordPart[] = [
          { at: Date.now(), kind: 'user', payload: { text, control: 'prompt' } },
          {
            at: Date.now() + 1,
            kind: 'assistant',
            payload: { text: 'Owner follow-up resumed in a new epoch' },
          },
        ];
        restored.enqueue(parts);
        state.pump.enqueue(parts);
        await state.pump.waitForIdle();
        await options.reportStatus({
          sessionId: event.sessionId,
          status: 'active',
          runtimeSessionId: resumedSession.id,
        });
        return resumed;
      },
      complete() {
        state.session.completeTurn();
      },
      stop() {
        stopInputs();
        signalTerminal({ status: 'failed', error: 'the lifecycle worker was stopped by the test' });
      },
    };

    const inputLoop = (async () => {
      if (options.inputs === undefined) return;
      for (;;) {
        const input = await Promise.race([options.inputs.next(), inputsStopped.then(() => null)]);
        if (input === null || terminalSeen) return;
        const part: OarStreamRecordPart = {
          at: Date.now(),
          kind: 'user',
          payload: {
            text: input.text,
            ...(input.clientMessageId !== undefined
              ? { clientMessageId: input.clientMessageId }
              : {}),
          },
        };
        currentLifecycle.enqueue([part]);
        state.pump.enqueue([part]);
        await state.pump.waitForIdle();
        const landed = await state.session.deliver(input.text, {
          ...(input.clientMessageId !== undefined ? { inputId: input.clientMessageId } : {}),
        });
        if (landed.landed === 'rejected') {
          signalTerminal({
            status: 'failed',
            error: `worker input rejected: ${landed.code}: ${landed.reason}`,
          });
          return;
        }
        await state.pump.waitForIdle();
      }
    })().catch((error) => {
      signalTerminal({
        status: 'failed',
        error: `worker input loop failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    });

    try {
      await state.pump.waitForIdle();
      await options.reportStatus({
        sessionId: event.sessionId,
        status: 'active',
        runtimeSessionId: opened.id,
      });
      const promptOutcome = await opened.prompt(event.prompt);
      if (promptOutcome.kind === 'rejected') {
        signalTerminal({
          status: 'failed',
          error: `${promptOutcome.code}: ${promptOutcome.reason}`,
        });
      }
      ready(control);

      const terminalState = await terminal;
      stopInputs();
      await inputLoop;
      await state.pump.waitForIdle();
      state.unsubscribe?.();
      await state.lifecycle.drain();
      await options.reportStatus({ sessionId: event.sessionId, status: terminalState.status });
      return settleDone({
        status: terminalState.status,
        runtimeSessionId: nativeSessionId,
        ...(terminalState.error !== undefined ? { error: terminalState.error } : {}),
        unackedRecords: state.pump.unackedRecords,
      });
    } catch (error) {
      signalTerminal({
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      });
      stopInputs();
      await inputLoop;
      try {
        await state.lifecycle.drain();
      } catch {
        // best-effort teardown for a failing run
      }
      await options.reportStatus({ sessionId: event.sessionId, status: 'failed' });
      settleDone({
        status: 'failed',
        runtimeSessionId: nativeSessionId,
        error: error instanceof Error ? error.message : String(error),
        unackedRecords: state.pump.unackedRecords,
      });
      throw error;
    }
  };

  return { runSession, controlReady, inspect };
}

test('OAR vNext single-task lifecycle survives warm-idle dispose, epoch re-entry, a live question, completion and stream backup', async () => {
  const durableRoot = makeTestTempDir('it-oar-vnext-lifecycle-');
  const dataDir = join(durableRoot, 'server');
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'server.db');
  const homeDir = join(durableRoot, 'home');
  const streamsDir = join(homeDir, 'streams');

  const first = await bootRealServer({
    providerBaseUrl: 'http://127.0.0.1:9',
    bare: true,
    dbPath,
    homeDir,
  });
  const teamId = first.teamId;
  const enrolled = await enrollRunner(first);
  const epoch1 = new MockOarSession(NATIVE_SESSION_ID);
  const fakeRuntime = createFakeRuntimeClient(epoch1);
  const harness = createLifecycleWorkerHarness(NATIVE_SESSION_ID);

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
    runSession: (input, options) => harness.runSession({ ...input, cwd: '/tmp/project' }, options),
    adapter: {
      createClient: () => fakeRuntime.client,
      retryBaseMs: 1,
      retryMaxMs: 1,
      sleep: async () => {},
    },
  });

  let control: LifecycleWorkerControl | undefined;
  let workerSessionId = '';
  let finalReadback: StreamReadResponse | undefined;
  let originalBytes: Buffer | undefined;

  try {
    await connectedPromise;
    await waitFor(() => first.svc.machineHub?.isConnected(enrolled.machineId) === true, 10_000, 5);

    const oar = workerDispatchDeps(first, homeDir);
    const deps = chiefToolDeps(first, oar);
    const ctx = chiefToolCtx(first);

    const dispatch = oarWorkerDispatchResponseSchema.parse(
      JSON.parse(
        await executeChiefTool(deps, ctx, 'dispatch_oar_worker', {
          machineId: enrolled.machineId,
          prompt: ROOT_PROMPT,
          clientMessageId: DISPATCH_ID,
        }),
      ),
    );
    workerSessionId = dispatch.workerSessionId;
    expect(dispatch).toMatchObject({
      requestId: DISPATCH_ID,
      machineId: enrolled.machineId,
      status: 'opening',
    });

    control = await harness.controlReady;
    expect(fakeRuntime.openedOptions).toEqual([{ cwd: '/tmp/project' }]);

    epoch1.emitToolStarted('call-1', 'shell');
    epoch1.emitThinking('Checking the test layout');
    epoch1.emitAssistant('The worker is ready');
    epoch1.emitToolEnded('call-1');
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
    const afterInitial = await readOwnerRecords(first.url, workerSessionId);
    expect(afterInitial.records).toHaveLength(8);
    expect(afterInitial.latestGlobalSeq).toBe(8);
    assertContiguousUnique(afterInitial.records);
    expect(afterInitial.records.map((record) => record.kind)).toEqual([
      'lifecycle',
      'lifecycle',
      'user',
      'lifecycle',
      'tool',
      'thinking',
      'assistant',
      'tool',
    ]);

    const question = await control.injectQuestion({ requestId: QUESTION_ID, questions: QUESTIONS });
    await waitFor(
      () =>
        first.db.select().from(chiefMessage).where(eq(chiefMessage.id, QUESTION_ID)).all()
          .length === 1,
      5_000,
      10,
    );
    const cards = first.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, QUESTION_ID))
      .all();
    expect(cards).toHaveLength(1);
    const card = askQuestionContentOf(cards[0]?.content);
    expect(card?.status).toBe('pending');
    expect(card?.questions).toEqual(QUESTIONS);
    const threadId = cards[0]?.threadId ?? '';
    const inbox = first.db
      .select()
      .from(notification)
      .where(eq(notification.entityId, threadId))
      .all();
    expect(inbox).toHaveLength(1);
    expect(inbox[0]?.type).toBe('chief_message');

    // Replaying the exact question frame is a duplicate, and the live hook never re-announces it.
    const duplicate = await new MachineClient({
      serverUrl: first.url,
      getToken: () => enrolled.token,
    }).appendOarSessionRecords(workerSessionId, {
      sessionId: workerSessionId,
      runEpoch: question.runEpoch,
      records: [
        {
          oarSeq: question.oarSeq,
          at: question.at,
          kind: question.kind,
          payload: question.payload,
        },
      ],
    });
    expect(duplicate).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(
      first.db.select().from(chiefMessage).where(eq(chiefMessage.id, QUESTION_ID)).all(),
    ).toHaveLength(1);
    expect(
      first.db.select().from(notification).where(eq(notification.entityId, threadId)).all(),
    ).toHaveLength(1);

    const reply = await executeChiefTool(deps, ctx, 'send_oar_worker_input', {
      sessionId: workerSessionId,
      text: QUESTION_ANSWER,
      clientMessageId: ANSWER_ID,
    });
    expect(JSON.parse(reply)).toEqual({ ok: true });
    await waitFor(
      () =>
        epoch1.deliverCalls.some(
          (call) => call.input === QUESTION_ANSWER && call.inputId === ANSWER_ID,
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
            record.kind === 'user' && payload.control === 'steer' && payload.inputId === ANSWER_ID
          );
        });
      },
      10_000,
      10,
    );

    const beforeWarmIdle = await readOwnerRecords(first.url, workerSessionId);
    assertContiguousUnique(beforeWarmIdle.records);

    // Stage 2: warm idle -> one clean dispose -> durable snapshot with native id + epoch + oarSeq.
    const snapshot = await control.warmIdleAndDispose(WARM_IDLE_TTL_MS);
    expect(epoch1.disposeCalls).toBe(1);
    expect(snapshot).toMatchObject({
      sessionId: workerSessionId,
      nativeSessionId: NATIVE_SESSION_ID,
      runEpoch: 1,
    });
    expect(snapshot.lastAckedGlobalSeq).toBe(beforeWarmIdle.latestGlobalSeq);
    const epoch1OarSeqs = beforeWarmIdle.records
      .filter((record) => record.runEpoch === 1)
      .map((record) => record.oarSeq);
    expect(snapshot.nextOarSeq).toBe(Math.max(...epoch1OarSeqs) + 1);

    // Stage 2 continued: the owner follow-up re-enters into epoch 2 with the same native id.
    const resumed = await control.resumeWithFollowUp(FOLLOW_UP);
    expect(resumed).toMatchObject({ runEpoch: 2, nativeSessionId: NATIVE_SESSION_ID });
    expect(resumed.replayed).toEqual([]);
    expect(control.currentSession().id).toBe(NATIVE_SESSION_ID);
    expect(harness.inspect.reopened).toHaveLength(1);

    await waitFor(
      async () => {
        const readback = await readOwnerRecords(first.url, workerSessionId);
        return readback.records.some(
          (record) => record.runEpoch === 2 && payloadOf(record).text === FOLLOW_UP,
        );
      },
      10_000,
      10,
    );
    const afterReentry = await readOwnerRecords(first.url, workerSessionId);
    const epoch2Records = afterReentry.records.filter((record) => record.runEpoch === 2);
    expect(epoch2Records.map((record) => record.oarSeq)).toEqual(
      epoch2Records.map((_, index) => index),
    );
    expect(epoch2Records.every((record) => record.globalSeq > beforeWarmIdle.latestGlobalSeq)).toBe(
      true,
    );
    expect(
      epoch2Records.some(
        (record) => record.kind === 'user' && payloadOf(record).text === FOLLOW_UP,
      ),
    ).toBe(true);
    assertContiguousUnique(afterReentry.records);
    expect(
      new Set(afterReentry.records.map((record) => `${record.runEpoch}:${record.oarSeq}`)).size,
    ).toBe(afterReentry.records.length);

    control.complete();
    const result = await control.done;
    expect(result).toMatchObject({
      status: 'completed',
      runtimeSessionId: NATIVE_SESSION_ID,
      unackedRecords: [],
    });
    expect(harness.inspect.reopened.at(-1)?.disposeCalls).toBe(1);
    await waitFor(
      async () => (await readSession(first.url, workerSessionId)).status === 'completed',
      10_000,
      10,
    );
    const completedSession = await readSession(first.url, workerSessionId);
    expect(completedSession).toMatchObject({
      status: 'completed',
      runtimeSessionId: NATIVE_SESSION_ID,
    });

    const completionNotice = first.db
      .select()
      .from(notification)
      .where(eq(notification.entityId, workerSessionId))
      .all();
    expect(completionNotice).toHaveLength(1);
    expect(completionNotice[0]).toMatchObject({
      type: 'todo_done',
      readAt: null,
      deliveryStatus: 'none',
    });

    finalReadback = await readOwnerRecords(first.url, workerSessionId);
    assertContiguousUnique(finalReadback.records);
    expect(finalReadback.records.map((record) => record.runEpoch)).toContain(1);
    expect(finalReadback.records.map((record) => record.runEpoch)).toContain(2);
    expect(
      new Set(finalReadback.records.map((record) => `${record.runEpoch}:${record.oarSeq}`)).size,
    ).toBe(finalReadback.records.length);

    originalBytes = readFileSync(join(streamsDir, `${workerSessionId}.jsonl`));
  } finally {
    control?.stop();
    await stream.dispose();
    await first.close();
  }

  if (control === undefined || finalReadback === undefined || originalBytes === undefined) {
    throw new Error('the lifecycle worker never reached completion');
  }
  const completedReadback: StreamReadResponse = finalReadback;
  const completedStreamBytes: Buffer = originalBytes;

  // Stage 4: streams/ backup and atomic restore replay byte-identical records.
  const envKey = randomBytes(32).toString('base64');
  const key = Buffer.from(envKey, 'base64');
  const opened = openDbWithHandle(dbPath);
  let exported: { filename: string; buffer: Buffer; snapshotId: string };
  try {
    const service = createBackupService({
      dataDir,
      dbPath,
      statusPath: join(dataDir, 'backup-status.json'),
      streamsDir,
      sqlite: opened.sqlite,
      encryptionKeyEnv: envKey,
      minFreeBytes: 1024,
    });
    exported = await service.exportArchive();
  } finally {
    opened.close();
  }

  const entries = unpackTarGz(exported.buffer);
  const streamEntry = entries.find((entry) => entry.path === `streams/${workerSessionId}.jsonl`);
  expect(streamEntry).toBeDefined();
  expect(streamEntry?.content.equals(completedStreamBytes)).toBe(true);
  for (const hostFile of ['environment-id', 'secretbox.key', 'vapid.json']) {
    expect(entries.some((entry) => entry.path === hostFile)).toBe(false);
  }

  const restoredRoot = makeTestTempDir('it-oar-vnext-restore-');
  const restoredDataDir = join(restoredRoot, 'server');
  const restoredHomeDir = join(restoredRoot, 'home');
  const restoredStreamsDir = join(restoredHomeDir, 'streams');
  const manifest = restoreBackupArchiveToDir({
    encryptedArchive: encryptBackupPayload(exported.buffer, key, exported.snapshotId),
    snapshotId: exported.snapshotId,
    encryptionKey: key,
    targetDataDir: restoredDataDir,
    targetStreamsDir: restoredStreamsDir,
  });
  expect(manifest.files[`streams/${workerSessionId}.jsonl`]).toBeDefined();
  const restoredBytes = readFileSync(join(restoredStreamsDir, `${workerSessionId}.jsonl`));
  expect(restoredBytes.equals(completedStreamBytes)).toBe(true);

  const restored = openDbWithHandle(join(restoredDataDir, 'server.db'));
  try {
    const restoredStore = new OarStreamStore({
      db: restored.db,
      streamsDir: restoredStreamsDir,
      now: () => 2_000,
    });
    const read = await restoredStore.read({
      sessionId: workerSessionId,
      viewKind: 'worker',
      limit: 1000,
    });
    expect(read.records).toEqual(completedReadback.records);
    expect(read.latestGlobalSeq).toBe(completedReadback.latestGlobalSeq);
    assertContiguousUnique(read.records);
  } finally {
    restored.close();
  }

  const second = await bootRealServer({
    providerBaseUrl: 'http://127.0.0.1:9',
    bare: true,
    dbPath: join(restoredDataDir, 'server.db'),
    homeDir: restoredHomeDir,
  });
  try {
    expect(second.teamId).toBe(teamId);
    const restartedReadback = await readOwnerRecords(second.url, workerSessionId);
    expect(restartedReadback.records).toEqual(completedReadback.records);
    expect(restartedReadback.latestGlobalSeq).toBe(completedReadback.latestGlobalSeq);
    assertContiguousUnique(restartedReadback.records);
    expect(await readSession(second.url, workerSessionId)).toMatchObject({
      status: 'completed',
      runtimeSessionId: NATIVE_SESSION_ID,
    });
  } finally {
    await second.close();
  }
});
