import type {
  MachineOarSessionStatusBody,
  MachineOarWorkerEvent,
  StreamAppendResponse,
} from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  OarWorkerInputQueue,
  OarWorkerSessionDispatcher,
} from '../src/engine/oar/worker-stream-dispatcher.js';

function makeWorkerEvent(overrides: Partial<MachineOarWorkerEvent> = {}): MachineOarWorkerEvent {
  return {
    type: 'oar.worker.enqueue',
    sessionId: 'sess-1',
    runEpoch: 1,
    stepId: 'step-1',
    buildId: 'build-1',
    todoId: 'todo-1',
    projectId: 'proj-1',
    teamId: 'team-1',
    repoPath: '/tmp/repo',
    prompt: 'hello',
    runtime: 'claude',
    model: 'claude-sonnet-4-6',
    ...overrides,
  } as MachineOarWorkerEvent;
}

function okAppend(sessionId = 'sess-1', runEpoch = 1): StreamAppendResponse {
  return { sessionId, runEpoch, accepted: 1, duplicates: 0, lastGlobalSeq: 1 };
}

describe('OarWorkerInputQueue', () => {
  it('delivers pushed items in FIFO order and resolves waiters immediately', async () => {
    const queue = new OarWorkerInputQueue();
    queue.push({ text: 'first', clientMessageId: 'm1' });
    queue.push({ text: 'second' });
    expect(await queue.next()).toEqual({ text: 'first', clientMessageId: 'm1' });
    expect(await queue.next()).toEqual({ text: 'second' });

    const pending = queue.next();
    queue.push({ text: 'third' });
    expect(await pending).toEqual({ text: 'third' });
  });

  it('closes cleanly, releases pending waiters with null, and ignores later pushes', async () => {
    const queue = new OarWorkerInputQueue();
    const pending = queue.next();
    queue.close();
    expect(await pending).toBeNull();
    queue.push({ text: 'ignored' });
    expect(await queue.next()).toBeNull();
    queue.close();
  });
});

describe('OarWorkerSessionDispatcher', () => {
  it('enqueues work, delivers live input, and reports terminal status', async () => {
    const statuses: MachineOarSessionStatusBody[] = [];
    const seenInputs: unknown[] = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async (body) => {
        statuses.push(body);
      },
      runSession: async (_input, options) => {
        seenInputs.push(await options.inputs?.next(), await options.inputs?.next());
        await options.reportStatus({
          sessionId: 'sess-1',
          runEpoch: 1,
          status: 'completed',
        });
        return { status: 'completed' } as never;
      },
    });

    dispatcher.enqueue(makeWorkerEvent());
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: 'sess-1',
      runEpoch: 1,
      text: 'follow-up',
      clientMessageId: 'cm-1',
    });
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: 'sess-1',
      runEpoch: 1,
      text: 'use the other branch',
      clientMessageId: 'cm-2',
      interrupt: true,
    });

    await dispatcher.dispose();
    expect(seenInputs).toEqual([
      { text: 'follow-up', clientMessageId: 'cm-1' },
      { text: 'use the other branch', clientMessageId: 'cm-2', interrupt: true },
    ]);
    expect(statuses.some((s) => s.status === 'completed')).toBe(true);
  });

  it('holds new work when holdNewWork is active and releases on releaseHeldWork', async () => {
    let runs = 0;
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      runSession: async () => {
        runs += 1;
        return { status: 'completed' } as never;
      },
    });

    dispatcher.holdNewWork();
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-held', runEpoch: 2 }));
    expect(dispatcher.heldSessions().length).toBeGreaterThanOrEqual(1);
    expect(runs).toBe(0);

    dispatcher.releaseHeldWork();
    await dispatcher.dispose();
    expect(runs).toBe(1);
    expect(dispatcher.heldSessions()).toEqual([]);
  });

  it('reports runner failures as failed terminal status and invokes onError', async () => {
    const errors: Array<{ error: unknown; sessionId: string }> = [];
    const statuses: MachineOarSessionStatusBody[] = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async (body) => {
        statuses.push(body);
      },
      onError: (error, sessionId) => errors.push({ error, sessionId }),
      runSession: async () => {
        throw new Error('runner boom');
      },
    });

    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-fail', runEpoch: 3 }));
    await dispatcher.dispose();
    expect(statuses.some((s) => s.sessionId === 'sess-fail' && s.status === 'failed')).toBe(true);
    expect(errors.some((e) => e.sessionId === 'sess-fail')).toBe(true);
  });

  it('aborts an active epoch and skips re-running an aborted epoch', async () => {
    let runs = 0;
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      runSession: async (_input, options) => {
        runs += 1;
        await options.inputs?.next();
        return { status: 'completed' } as never;
      },
    });

    dispatcher.abort({ type: 'oar.worker.abort', sessionId: 'sess-aborted', runEpoch: 4 });
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-aborted', runEpoch: 4 }));
    await dispatcher.dispose();
    expect(runs).toBe(0);
  });

  it('skips enqueuing an epoch that was already disposed before start arrived', async () => {
    let runs = 0;
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      runSession: async () => {
        runs += 1;
        return { status: 'completed' } as never;
      },
    });

    dispatcher.dispose({
      type: 'oar.worker.dispose',
      sessionId: 'sess-disposed-early',
      runEpoch: 2,
    });
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-disposed-early', runEpoch: 2 }));
    await dispatcher.dispose();
    expect(runs).toBe(0);
  });

  it('skips spawning queued epochs aborted or disposed while waiting behind a prior epoch', async () => {
    const ranEpochs: number[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      runSession: async (input) => {
        ranEpochs.push(input.runEpoch);
        if (input.runEpoch === 1) await firstGate;
        return { status: 'completed' } as never;
      },
    });

    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-queued', runEpoch: 1 }));
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-queued', runEpoch: 2 }));
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-queued', runEpoch: 3 }));
    dispatcher.abort({ type: 'oar.worker.abort', sessionId: 'sess-queued', runEpoch: 2 });
    dispatcher.dispose({ type: 'oar.worker.dispose', sessionId: 'sess-queued', runEpoch: 3 });

    releaseFirst();
    await dispatcher.dispose();
    expect(ranEpochs).toEqual([1]);
  });

  it('settles unattached control abort/dispose promises when a runner fails before attach', async () => {
    let capturedControl: { abort(): Promise<unknown>; dispose(): Promise<void> } | undefined;
    let failRunner!: () => void;
    const runnerGate = new Promise<void>((resolve) => {
      failRunner = resolve;
    });
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      runSession: async (_input, options) => {
        capturedControl = options.control;
        await runnerGate;
        throw new Error('openSession failed before attach');
      },
    });

    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-open-fail', runEpoch: 1 }));
    await Promise.resolve();
    const abortPromise = capturedControl!.abort();
    const disposePromise = capturedControl!.dispose();
    failRunner();
    await dispatcher.dispose();

    const settled = await Promise.race([
      Promise.all([abortPromise, disposePromise]).then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 150)),
    ]);
    expect(settled).toBe('settled');
  });

  it('reclaimIdleSessions skips preserve retention unless includeProtected is true and honors maxIdleMs', async () => {
    const disposed: string[] = [];
    const ready: Array<() => void> = [];
    let readyCount = 0;
    const waitBothReady = new Promise<void>((resolve) => {
      ready.push(resolve);
    });
    const releases = new Map<string, () => void>();

    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      runSession: async (input, options) => {
        const retention = input.sessionId === 'sess-preserve' ? 'preserve' : 'reclaim_promptly';
        const done = new Promise<void>((resolve) => {
          releases.set(input.sessionId, resolve);
        });
        options.control?.attach({
          dispose: async () => {
            disposed.push(input.sessionId);
            releases.get(input.sessionId)?.();
          },
        } as never);
        options.control?.setWarmIdle(true, retention);
        readyCount += 1;
        if (readyCount === 2) ready[0]?.();
        await done;
        return { status: 'completed' } as never;
      },
    });

    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-reclaim', runEpoch: 1 }));
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-preserve', runEpoch: 1 }));
    await waitBothReady;

    const tooSoon = await dispatcher.reclaimIdleSessions({
      maxIdleMs: 60_000,
      now: Date.now() - 1_000,
    });
    expect(tooSoon).toBe(0);
    expect(disposed).toEqual([]);

    const defaultReclaimed = await dispatcher.reclaimIdleSessions({ maxIdleMs: 0 });
    expect(defaultReclaimed).toBe(1);
    expect(disposed).toEqual(['sess-reclaim']);

    const explicitFalseReclaimed = await dispatcher.reclaimIdleSessions({
      maxIdleMs: 0,
      includeProtected: false,
    });
    expect(explicitFalseReclaimed).toBe(0);
    expect(disposed).toEqual(['sess-reclaim']);

    const protectedReclaimed = await dispatcher.reclaimIdleSessions({
      maxIdleMs: 0,
      includeProtected: true,
    });
    expect(protectedReclaimed).toBe(1);
    expect(disposed).toEqual(['sess-reclaim', 'sess-preserve']);

    await dispatcher.dispose();
  });
});
