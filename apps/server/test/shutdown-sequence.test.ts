import { afterEach, expect, test, vi } from 'vitest';
import { openMemoryDb } from '../src/db/client.js';
import {
  isStepHeldBySmartBatch,
  registerHeldWorkerWake,
} from '../src/services/coordinator/holding-updates.js';
import {
  clearShutdownHoldingState,
  runShutdownSteps,
  SHUTDOWN_TURN_DRAIN_MS,
} from '../src/system/shutdown-sequence.js';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
});

test('teardown steps run side by side instead of one after another', async () => {
  const gates = [deferred(), deferred(), deferred(), deferred()];
  let startedCount = 0;
  let finished = false;

  const running = runShutdownSteps(
    gates.map((gate) => ({
      run: () => {
        startedCount += 1;
        return gate.promise;
      },
    })),
  ).then(() => {
    finished = true;
  });

  await Promise.resolve();
  expect(startedCount).toBe(gates.length);
  expect(finished).toBe(false);

  for (const gate of gates) gate.resolve();
  await running;
  expect(finished).toBe(true);
});

test('a step that never returns is cut at its own deadline', async () => {
  vi.useFakeTimers();
  let settled = false;
  const running = runShutdownSteps([
    { run: () => new Promise<void>(() => {}), deadlineMs: 150 },
    { run: () => Promise.resolve() },
  ]).then(() => {
    settled = true;
  });

  await vi.advanceTimersByTimeAsync(149);
  expect(settled).toBe(false);

  await vi.advanceTimersByTimeAsync(1);
  await running;
  expect(settled).toBe(true);
});

test('a failing step does not stop the rest or the final seal', async () => {
  const secondStep = deferred();
  const sealed: string[] = [];

  const running = runShutdownSteps(
    [
      {
        run: () => Promise.reject(new Error('tailnet already gone')),
      },
      { run: () => secondStep.promise },
    ],
    {
      run: () => {
        sealed.push('otel');
        return Promise.resolve();
      },
    },
  );

  await Promise.resolve();
  expect(sealed).toEqual([]);

  secondStep.resolve();
  await running;
  expect(sealed).toEqual(['otel']);
});

test('an in-flight turn gets minutes to finish, not the seconds a deploy restart takes', () => {
  expect(SHUTDOWN_TURN_DRAIN_MS).toBeGreaterThanOrEqual(60_000);
});

test('the shutdown waits for a turn that is still answering', async () => {
  vi.useFakeTimers();
  const turn = deferred();
  let finished = false;
  let shutdownDone = false;

  const running = runShutdownSteps([
    {
      run: async () => {
        await turn.promise;
        finished = true;
      },
      deadlineMs: SHUTDOWN_TURN_DRAIN_MS,
    },
  ]).then(() => {
    shutdownDone = true;
  });

  await vi.advanceTimersByTimeAsync(30_000);
  expect(finished).toBe(false);
  expect(shutdownDone).toBe(false);

  turn.resolve();
  await running;
  expect(finished).toBe(true);
  expect(shutdownDone).toBe(true);
});

test('clearShutdownHoldingState cancels armed holding timers and clears held state', async () => {
  vi.useFakeTimers();
  const db = openMemoryDb();
  const wakeMachine = vi.fn();
  const now = 1_700_000_000_000;
  const reg = registerHeldWorkerWake(db, {
    threadId: 'thread-shutdown-1',
    teamId: 'team-1',
    userId: 'user-1',
    stepId: 'step-1',
    reason: 'concurrent_workers',
    item: {
      todoId: 'todo-1',
      title: 'Task 1',
      status: 'completed',
    },
    delayMs: 5_000,
    now,
    wakeMachine,
  });
  expect(reg.heldCount).toBe(1);
  expect(isStepHeldBySmartBatch(db, 'thread-shutdown-1', 'step-1', now)).toBe(true);
  expect(vi.getTimerCount()).toBe(1);

  clearShutdownHoldingState(db);

  expect(isStepHeldBySmartBatch(db, 'thread-shutdown-1', 'step-1', now)).toBe(false);
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(wakeMachine).not.toHaveBeenCalled();

  clearShutdownHoldingState(db);
  expect(isStepHeldBySmartBatch(db, 'thread-shutdown-1', 'step-1', now)).toBe(false);
});
