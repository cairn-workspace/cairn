import type {
  MachineOarSessionStatusBody,
  MachineOarWorkerEvent,
  StreamAppendResponse,
} from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  OarWorkerInputQueue,
  OarWorkerSessionDispatcher,
} from '../src/runtime/oar/worker-stream-dispatcher.js';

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
});
