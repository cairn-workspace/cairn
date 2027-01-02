import type {
  AvailableInstallation,
  ControlOutcome,
  Frame,
  RawEvent,
  RequestBody,
  RequestRecord,
  ResponseRecord,
} from '@botiverse/oar';
import { describe, expect, test } from 'vitest';
import {
  type OarRuntimeClient,
  type OarRuntimeSession,
  OarWorkerControl,
  type OarWorkerInput,
  type OarWorkerInputQueue,
  runOarSession,
} from '../src/engine/adapter.js';
import {
  DEFAULT_FINISHED_KEEPALIVE_TTL_MS,
  type WorkerLifecycleClock,
} from '../src/engine/lifecycle.js';

const INSTALLATION: AvailableInstallation = {
  kind: 'available',
  via: 'executable',
  command: '/usr/local/bin/pi',
  version: 'test',
};

class SteerFenceFakeSession implements OarRuntimeSession {
  private observer: ((record: RawEvent) => void) | undefined;
  readonly delivered: string[] = [];
  private seq = 0;

  constructor(readonly id: string) {}

  rawEvents(observer: (record: RawEvent) => void): () => void {
    this.observer = observer;
    return () => {
      if (this.observer === observer) this.observer = undefined;
    };
  }

  async prompt(input: string): Promise<ControlOutcome> {
    this.delivered.push(input);
    const req: RequestRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.seq++,
      receivedAt: 1,
      kind: 'request',
      id: `r-${this.seq}`,
      direction: 'toRuntime',
      body: { kind: 'prompt', input } as RequestBody,
    };
    this.observer?.(req);
    const res: ResponseRecord = {
      sessionId: this.id,
      agentPath: [],
      seq: this.seq++,
      receivedAt: 2,
      kind: 'response',
      requestId: req.id,
      body: { kind: 'accepted' },
    };
    this.observer?.(res);
    const frame: Frame = {
      sessionId: this.id,
      agentPath: [],
      seq: this.seq++,
      receivedAt: 3,
      kind: 'frame',
      body: {
        type: 'fake/frame',
        native: { fake: true },
        events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
      },
    };
    this.observer?.(frame);
    return { kind: 'accepted', seq: req.seq, requestId: req.id, request: req, response: res };
  }

  async deliver(input: string) {
    const result = await this.prompt(input);
    return { landed: 'prompted' as const, inputId: `d-${this.seq}`, result };
  }

  async abort(): Promise<ControlOutcome> {
    return this.prompt('');
  }

  async dispose(): Promise<void> {}
}

class TestInputQueue implements OarWorkerInputQueue {
  private readonly items: OarWorkerInput[] = [];
  private readonly waiters: Array<(value: OarWorkerInput | null) => void> = [];
  private closed = false;

  push(input: OarWorkerInput): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) waiter(input);
    else this.items.push(input);
  }

  hasPending(): boolean {
    return this.items.length > 0;
  }

  next(): Promise<OarWorkerInput | null> {
    const item = this.items.shift();
    if (item !== undefined) return Promise.resolve(item);
    if (this.closed) return Promise.resolve(null);
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) waiter(null);
  }
}

describe('holdWarmIdle steer fence (#9014)', () => {
  test('delivers a steer queued while warm_idle status report is in flight even when reclaim_promptly expires immediately', async () => {
    const session = new SteerFenceFakeSession('rt-steer-fence');
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => session,
    };
    const inputQueue = new TestInputQueue();
    const control = new OarWorkerControl();
    let now = 10_000;
    const clock: WorkerLifecycleClock = {
      now: () => now,
      setTimer: (delayMs, callback) => {
        const timer = setTimeout(callback, delayMs);
        return {
          cancel() {
            clearTimeout(timer);
          },
        };
      },
    };
    let warmIdleReports = 0;

    const result = await runOarSession(
      {
        sessionId: 'sess-steer-fence',
        runEpoch: 1,
        runtime: 'pi',
        prompt: 'turn 1',
        cwd: '/tmp',
      },
      {
        createClient: () => client,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        lifecycle: {
          keepaliveTtlMs: 120_000,
          clock,
        },
        control,
        inputs: inputQueue,
        append: async (req) => ({
          sessionId: req.sessionId,
          runEpoch: req.runEpoch,
          accepted: req.records.length,
          duplicates: 0,
          lastGlobalSeq: req.records.length,
        }),
        reportStatus: async (body) => {
          if (body.status === 'warm_idle') {
            warmIdleReports += 1;
            if (warmIdleReports === 1) {
              now += DEFAULT_FINISHED_KEEPALIVE_TTL_MS + 1_000;
              control.noteInputActivity();
              inputQueue.push({ text: 'owner steer arriving during warm_idle report' });
            } else {
              inputQueue.close();
            }
            return { ok: true, warmRetention: 'reclaim_promptly' };
          }
          return { ok: true };
        },
      },
    );

    expect(result.status).toBe('completed');
    expect(control.warmIdle).toBe(false);
    expect(session.delivered).toEqual(['turn 1', 'owner steer arriving during warm_idle report']);
  });

  test('mid-turn input clears pendingInput so keepalive expiry ends the run cleanly (#9443)', async () => {
    let observer: ((record: RawEvent) => void) | undefined;
    let seq = 0;
    let resolvePromptHold!: () => void;
    const promptHold = new Promise<void>((r) => {
      resolvePromptHold = r;
    });
    let resolveDeliverSeen!: () => void;
    const deliverSeen = new Promise<void>((r) => {
      resolveDeliverSeen = r;
    });
    const delivered: string[] = [];
    const mkReq = (input: string): RequestRecord => ({
      sessionId: 'rt-mid',
      agentPath: [],
      seq: seq++,
      receivedAt: 1,
      kind: 'request',
      id: `r-${seq}`,
      direction: 'toRuntime',
      body: { kind: 'prompt', input } as RequestBody,
    });
    const mkRes = (requestId: string): ResponseRecord => ({
      sessionId: 'rt-mid',
      agentPath: [],
      seq: seq++,
      receivedAt: 2,
      kind: 'response',
      requestId,
      body: { kind: 'accepted' },
    });
    const session: OarRuntimeSession = {
      id: 'rt-mid',
      rawEvents(cb) {
        observer = cb;
        return () => {
          if (observer === cb) observer = undefined;
        };
      },
      async prompt(input) {
        delivered.push(input);
        const req = mkReq(input);
        observer?.(req);
        const res = mkRes(req.id);
        observer?.(res);
        void promptHold.then(() => {
          observer?.({
            sessionId: 'rt-mid',
            agentPath: [],
            seq: seq++,
            receivedAt: 3,
            kind: 'frame',
            body: {
              type: 'fake/frame',
              native: { fake: true },
              events: [{ kind: 'turn_ended', outcome: { kind: 'completed' } }],
            },
          } as Frame);
        });
        return { kind: 'accepted', seq: req.seq, requestId: req.id, request: req, response: res };
      },
      async deliver(input) {
        delivered.push(input);
        const req = mkReq(input);
        const res = mkRes(req.id);
        resolveDeliverSeen();
        return {
          landed: 'steered' as const,
          inputId: `d-${seq}`,
          result: {
            kind: 'accepted',
            seq: req.seq,
            requestId: req.id,
            request: req,
            response: res,
          },
        };
      },
      async abort() {
        return { kind: 'accepted' } as ControlOutcome;
      },
      async dispose() {},
    };
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => session,
    };
    const inputQueue = new TestInputQueue();
    const control = new OarWorkerControl();
    let warmIdleSawTrue = false;
    const runPromise = runOarSession(
      { sessionId: 'sess-mid-turn', runEpoch: 1, runtime: 'pi', prompt: 'turn 1', cwd: '/tmp' },
      {
        createClient: () => client,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        lifecycle: { keepaliveTtlMs: 30 },
        control,
        inputs: inputQueue,
        append: async (req) => ({
          sessionId: req.sessionId,
          runEpoch: req.runEpoch,
          accepted: req.records.length,
          duplicates: 0,
          lastGlobalSeq: req.records.length,
        }),
        reportStatus: async (body) => {
          if (body.status === 'active') {
            control.noteInputActivity();
            inputQueue.push({ text: 'mid-turn steer', clientMessageId: 'msg-mid-1' });
            void deliverSeen.then(() => resolvePromptHold());
          }
          if (body.status === 'warm_idle') return { ok: true, warmRetention: 'reclaim_promptly' };
          return { ok: true };
        },
      },
    );
    const poll = setInterval(() => {
      if (control.warmIdle) warmIdleSawTrue = true;
    }, 5);
    const outcome = await Promise.race([
      runPromise.then((res) => ({ timedOut: false as const, res })),
      new Promise<{ timedOut: true }>((r) => setTimeout(() => r({ timedOut: true }), 400)),
    ]);
    clearInterval(poll);
    if (outcome.timedOut) {
      await control.dispose();
      await runPromise;
    }
    expect(outcome.timedOut).toBe(false);
    if (!outcome.timedOut) expect(outcome.res.status).toBe('completed');
    expect(warmIdleSawTrue).toBe(true);
    expect(delivered).toEqual(['turn 1', 'mid-turn steer']);
  });
});
