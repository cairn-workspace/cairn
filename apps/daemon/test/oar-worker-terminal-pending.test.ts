import type { MachineOarSessionStatusBody } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { OarWorkerSessionDispatcher } from '../src/runtime/oar/worker-stream.js';

const DISPATCH = {
  type: 'oar.worker' as const,
  sessionId: 'session-1',
  runtime: 'antigravity' as const,
  prompt: 'open a PR for the fix',
  runEpoch: 1,
  clientMessageId: 'client-1',
};

function dispatcherWithFlakyStatus(failTerminalTimes: number) {
  const delivered: MachineOarSessionStatusBody[] = [];
  let terminalFailures = 0;
  const server: { closedError?: Error } = {};
  const dispatcher = new OarWorkerSessionDispatcher({
    append: async (input) => ({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      accepted: input.records.length,
      duplicates: 0,
      lastGlobalSeq: input.records.at(-1)?.oarSeq ?? 0,
    }),
    reportStatus: async (input) => {
      if (server.closedError) throw server.closedError;
      if (input.status === 'completed' && terminalFailures < failTerminalTimes) {
        terminalFailures += 1;
        throw new Error('fetch failed: ECONNRESET');
      }
      delivered.push(input);
      return {};
    },
    onError: () => {},
    runSession: async (input, options) => {
      await options.reportStatus({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        status: 'active',
      });
      await options.reportStatus({
        sessionId: input.sessionId,
        runEpoch: input.runEpoch,
        status: 'completed',
      });
      return { status: 'completed', runtimeSessionId: 'agy-native-1', unackedRecords: [] };
    },
  });
  return { dispatcher, delivered, server };
}

describe('OAR worker terminal status that never reached the server', () => {
  test('keeps the finished epoch in the heartbeat held list so the server does not re-dispatch it', async () => {
    const { dispatcher } = dispatcherWithFlakyStatus(Number.POSITIVE_INFINITY);
    dispatcher.enqueue(DISPATCH);
    await dispatcher.dispose();

    expect(dispatcher.heldSessions()).toEqual([
      { sessionId: 'session-1', runEpoch: 1, phase: 'terminal_pending' },
    ]);
  });

  test('re-reports the unsent terminal status on the next heartbeat and then stops holding it', async () => {
    const { dispatcher, delivered } = dispatcherWithFlakyStatus(2);
    dispatcher.enqueue(DISPATCH);
    await dispatcher.dispose();
    expect(delivered.map((s) => s.status)).toEqual(['active']);

    await dispatcher.flushPendingTerminals();

    expect(delivered.map((s) => s.status)).toEqual(['active', 'completed']);
    expect(dispatcher.heldSessions()).toEqual([]);
    expect(dispatcher.pendingTerminalCount).toBe(0);
  });

  test('drops the pending terminal when the server says the epoch is already closed', async () => {
    const { dispatcher, server } = dispatcherWithFlakyStatus(2);
    dispatcher.enqueue(DISPATCH);
    await dispatcher.dispose();
    server.closedError = Object.assign(new Error('session closed'), {
      status: 409,
      code: 'stale_run_epoch',
    });

    await dispatcher.flushPendingTerminals();

    expect(dispatcher.heldSessions()).toEqual([]);
  });
});
