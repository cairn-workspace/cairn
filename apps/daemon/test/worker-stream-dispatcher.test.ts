import type {
  MachineOarSessionStatusBody,
  MachineOarWorkerControlEvent,
  MachineOarWorkerControlResultBody,
  MachineOarWorkerEvent,
  StreamAppendRequest,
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

  it('deduplicates repeated pushes with the same clientMessageId while keeping distinct or unkeyed inputs', async () => {
    const queue = new OarWorkerInputQueue();
    queue.push({ text: 'first steer', clientMessageId: 'steer-dup-1' });
    queue.push({ text: 'first steer duplicate', clientMessageId: 'steer-dup-1' });
    queue.push({ text: 'second steer', clientMessageId: 'steer-distinct-2' });
    queue.push({ text: 'unkeyed 1' });
    queue.push({ text: 'unkeyed 2' });
    expect(await queue.next()).toEqual({ text: 'first steer', clientMessageId: 'steer-dup-1' });
    expect(await queue.next()).toEqual({
      text: 'second steer',
      clientMessageId: 'steer-distinct-2',
    });
    expect(await queue.next()).toEqual({ text: 'unkeyed 1' });
    expect(await queue.next()).toEqual({ text: 'unkeyed 2' });
  });

  it('tracks queued -> delivering -> delivered states and allows retry after releaseRejected', async () => {
    const queue = new OarWorkerInputQueue();
    queue.push({ text: 'steer attempt 1', clientMessageId: 'steer-retry-1' });
    // Still queued: duplicate ignored.
    queue.push({ text: 'steer dup while queued', clientMessageId: 'steer-retry-1' });
    expect(await queue.next()).toEqual({
      text: 'steer attempt 1',
      clientMessageId: 'steer-retry-1',
    });
    // Delivering: duplicate still ignored.
    queue.push({ text: 'steer dup while delivering', clientMessageId: 'steer-retry-1' });
    // Rejected: release lock so legitimate retry enters the queue again.
    queue.releaseRejected('steer-retry-1');
    queue.push({ text: 'steer attempt 2', clientMessageId: 'steer-retry-1' });
    expect(await queue.next()).toEqual({
      text: 'steer attempt 2',
      clientMessageId: 'steer-retry-1',
    });
    // Delivered: duplicate permanently ignored for this epoch.
    queue.markDelivered('steer-retry-1');
    queue.push({ text: 'steer dup after delivered', clientMessageId: 'steer-retry-1' });
    queue.push({ text: 'sentinel', clientMessageId: 'steer-sentinel' });
    expect(await queue.next()).toEqual({
      text: 'sentinel',
      clientMessageId: 'steer-sentinel',
    });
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

  it('deduplicates repeated dispatcher.input calls sharing the same clientMessageId within an epoch', async () => {
    const seenInputs: unknown[] = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      runSession: async (_input, options) => {
        seenInputs.push(await options.inputs?.next(), await options.inputs?.next());
        await options.reportStatus({
          sessionId: 'sess-dup',
          runEpoch: 1,
          status: 'completed',
        });
        return { status: 'completed' } as never;
      },
    });
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-dup', runEpoch: 1 }));
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: 'sess-dup',
      runEpoch: 1,
      text: 'same steer',
      clientMessageId: 'steer-dup-2',
    });
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: 'sess-dup',
      runEpoch: 1,
      text: 'same steer again',
      clientMessageId: 'steer-dup-2',
    });
    dispatcher.input({
      type: 'oar.worker.input',
      sessionId: 'sess-dup',
      runEpoch: 1,
      text: 'next steer',
      clientMessageId: 'steer-next-3',
    });
    await dispatcher.dispose();
    expect(seenInputs).toEqual([
      { text: 'same steer', clientMessageId: 'steer-dup-2' },
      { text: 'next steer', clientMessageId: 'steer-next-3' },
    ]);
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
  it('routes setModel, answer_approval, configure, and setEffort control requests with accepted and rejected outcomes', async () => {
    const controlResults: MachineOarWorkerControlResultBody[] = [];
    let release!: () => void;
    let attached!: () => void;
    const waitAttached = new Promise<void>((r) => {
      attached = r;
    });
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      reportControlResult: async (_s, body) => {
        controlResults.push(body);
      },
      runSession: async (_i, options) => {
        options.control?.attach({
          setModel: async (m: string) =>
            m === 'ok-model'
              ? { kind: 'accepted' }
              : { kind: 'rejected', code: 'unsupported', reason: 'bad model' },
          answerApproval: async (id: string) =>
            id === 'req-ok'
              ? { kind: 'answered' }
              : { kind: 'rejected', code: 'not_found', reason: 'unknown approval' },
          configure: async (c: { model?: string; effort?: string }) =>
            c.model === 'cfg-ok'
              ? { kind: 'accepted' }
              : { kind: 'rejected', code: 'invalid', reason: 'bad config' },
          setEffort: async (e: string) =>
            e === 'high'
              ? { kind: 'accepted' }
              : { kind: 'rejected', code: 'unsupported', reason: 'bad effort' },
          dispose: async () => {
            release();
          },
        } as never);
        attached();
        await new Promise<void>((r) => {
          release = r;
        });
        return { status: 'completed' } as never;
      },
    });
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-ctrl', runEpoch: 1 }));
    await waitAttached;
    const send = (requestId: string, payload: MachineOarWorkerControlEvent['payload']) =>
      dispatcher.control({
        type: 'oar.worker.control',
        sessionId: 'sess-ctrl',
        runEpoch: 1,
        requestId,
        payload,
      });
    await send('r1', { action: 'setModel', model: 'ok-model' });
    await send('r2', { action: 'setModel', model: 'bad' });
    await send('r3', {
      action: 'answer_approval',
      requestId: 'req-ok',
      decision: { kind: 'allow_once' },
    });
    await send('r4', {
      action: 'answer_approval',
      requestId: 'req-bad',
      decision: { kind: 'reject' },
    });
    await send('r5', { action: 'configure', model: 'cfg-ok', effort: 'medium' });
    await send('r6', { action: 'configure', model: 'cfg-bad' });
    await send('r7', { action: 'setEffort', effort: 'high' });
    await send('r8', { action: 'setEffort', effort: 'low' });
    expect(controlResults.map((r) => [r.requestId, r.ok, r.error])).toEqual([
      ['r1', true, undefined],
      ['r2', false, 'bad model'],
      ['r3', true, undefined],
      ['r4', false, 'unknown approval'],
      ['r5', true, undefined],
      ['r6', false, 'bad config'],
      ['r7', true, undefined],
      ['r8', false, 'bad effort'],
    ]);
    release();
    await dispatcher.dispose();
  });

  it('skips synthetic runtime_exited error append when runner already appended an error record', async () => {
    const appended: StreamAppendRequest[] = [];
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => {
        appended.push(req);
        return okAppend(req.sessionId, req.runEpoch);
      },
      reportStatus: async () => {},
      runSession: async (input, options) => {
        await options.append({
          sessionId: input.sessionId,
          runEpoch: input.runEpoch,
          records: [
            { oarSeq: 0, at: Date.now(), kind: 'error', payload: { reason: 'explicit failure' } },
          ],
        });
        return { status: 'failed', error: 'explicit failure' } as never;
      },
    });
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-err-dedup', runEpoch: 1 }));
    await dispatcher.dispose();
    const errorRecords = appended.flatMap((req) =>
      req.records.filter((rec) => rec.kind === 'error'),
    );
    expect(errorRecords).toHaveLength(1);
    expect(errorRecords[0]?.payload).toMatchObject({ reason: 'explicit failure' });
  });

  it('treats terminal close-rejection as delivered without onError while propagating non-terminal close-rejection', async () => {
    const errors: unknown[] = [];
    let nonTermRejected = false;
    const closeErr = Object.assign(new Error('HTTP 404 session closed'), { status: 404 });
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async (body) => {
        if (body.sessionId === 'sess-term-close' && body.status === 'completed') throw closeErr;
        if (body.sessionId === 'sess-nonterm-close' && body.status === 'active') throw closeErr;
      },
      onError: (err) => {
        errors.push(err);
      },
      runSession: async (input, options) => {
        if (input.sessionId === 'sess-term-close') {
          await options.reportStatus({
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            status: 'completed',
          });
          return { status: 'completed' } as never;
        }
        try {
          await options.reportStatus({
            sessionId: input.sessionId,
            runEpoch: input.runEpoch,
            status: 'active',
          });
        } catch {
          nonTermRejected = true;
        }
        return { status: 'completed' } as never;
      },
    });
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-term-close', runEpoch: 1 }));
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-nonterm-close', runEpoch: 1 }));
    await dispatcher.dispose();
    expect(nonTermRejected).toBe(true);
    expect(errors).toEqual([]);
  });

  it('graceful dispose releases warm-idle workers immediately while letting active turns drain', async () => {
    const disposed: string[] = [];
    let releaseActive!: () => void;
    let releaseWarm!: () => void;
    let readyCount = 0;
    let bothReady!: () => void;
    const waitReady = new Promise<void>((r) => {
      bothReady = r;
    });
    const dispatcher = new OarWorkerSessionDispatcher({
      append: async (req) => okAppend(req.sessionId, req.runEpoch),
      reportStatus: async () => {},
      runSession: async (input, options) => {
        const isWarm = input.sessionId === 'sess-warm';
        const done = new Promise<void>((r) => {
          if (isWarm) releaseWarm = r;
          else releaseActive = r;
        });
        options.control?.attach({
          dispose: async () => {
            disposed.push(input.sessionId);
            if (isWarm) releaseWarm();
            else releaseActive();
          },
        } as never);
        if (isWarm) options.control?.setWarmIdle(true, 'preserve');
        readyCount += 1;
        if (readyCount === 2) bothReady();
        await done;
        return { status: 'completed' } as never;
      },
    });
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-warm', runEpoch: 1 }));
    dispatcher.enqueue(makeWorkerEvent({ sessionId: 'sess-active', runEpoch: 1 }));
    await waitReady;
    const shutdown = dispatcher.dispose({ force: false });
    await new Promise((r) => setTimeout(r, 15));
    expect(disposed).toEqual(['sess-warm']);
    releaseActive();
    await shutdown;
    expect(disposed).toEqual(['sess-warm']);
  });
});
