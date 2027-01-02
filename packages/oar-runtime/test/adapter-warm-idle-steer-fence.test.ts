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

  constructor(
    readonly id: string,
    private readonly endsTurn: (input: string) => boolean = () => true,
  ) {}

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
    const accepted = {
      kind: 'accepted' as const,
      seq: req.seq,
      requestId: req.id,
      request: req,
      response: res,
    };
    if (!this.endsTurn(input)) return accepted;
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
    return accepted;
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

  test('a run that got a message while it worked still ends when its keepalive ends (#9443)', async () => {
    const control = new OarWorkerControl();
    const inputQueue = new TestInputQueue();
    const session = new SteerFenceFakeSession('rt-steered', (input) => input !== 'turn 1');
    const client: OarRuntimeClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async () => session,
    };
    const statuses: string[] = [];
    let warm: boolean | undefined;
    const run = runOarSession(
      { sessionId: 'sess-steered', runEpoch: 1, runtime: 'pi', prompt: 'turn 1', cwd: '/tmp' },
      {
        createClient: () => client,
        retryBaseMs: 0,
        retryMaxMs: 0,
        sleep: async () => {},
        lifecycle: {
          keepaliveTtlMs: 30,
          clock: {
            now: () => Date.now(),
            setTimer: (delayMs, callback) => {
              const timer = setTimeout(() => {
                warm = control.warmIdle;
                callback();
              }, delayMs);
              return { cancel: () => clearTimeout(timer) };
            },
          },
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
          statuses.push(body.status);
          return { ok: true };
        },
      },
    );
    control.noteInputActivity();
    inputQueue.push({ text: 'message in the middle of the turn', clientMessageId: 'mid' });
    const ended = await Promise.race([
      run.then(() => 'ended'),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 1_500)),
    ]);
    inputQueue.close();

    expect(session.delivered).toEqual(['turn 1', 'message in the middle of the turn']);
    expect(warm).toBe(true);
    expect(ended).toBe('ended');
    expect(statuses.at(-1)).toBe('disposed');
  });
});
