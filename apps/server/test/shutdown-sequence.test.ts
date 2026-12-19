import { expect, test } from 'vitest';
import {
  runShutdownSteps,
  SHUTDOWN_TURN_DRAIN_MS,
} from '../src/services/system/shutdown-sequence.js';

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test('teardown steps run side by side instead of one after another', async () => {
  const started = Date.now();
  await runShutdownSteps([
    { run: () => sleep(120) },
    { run: () => sleep(120) },
    { run: () => sleep(120) },
    { run: () => sleep(120) },
  ]);
  expect(Date.now() - started).toBeLessThan(240);
});

test('a step that never returns is cut at its own deadline', async () => {
  const started = Date.now();
  await runShutdownSteps([
    { run: () => new Promise<void>(() => {}), deadlineMs: 150 },
    { run: () => sleep(10) },
  ]);
  const elapsed = Date.now() - started;
  expect(elapsed).toBeGreaterThanOrEqual(140);
  expect(elapsed).toBeLessThan(600);
});

test('a failing step does not stop the rest or the final seal', async () => {
  const sealed: string[] = [];
  await runShutdownSteps(
    [
      {
        run: () => Promise.reject(new Error('tailnet already gone')),
      },
      { run: () => sleep(20) },
    ],
    {
      run: () => {
        sealed.push('otel');
        return Promise.resolve();
      },
    },
  );
  expect(sealed).toEqual(['otel']);
});

test('an in-flight turn gets minutes to finish, not the seconds a deploy restart takes', () => {
  expect(SHUTDOWN_TURN_DRAIN_MS).toBeGreaterThanOrEqual(60_000);
});

test('the shutdown waits for a turn that is still answering', async () => {
  let finished = false;
  await runShutdownSteps([
    {
      run: async () => {
        await sleep(400);
        finished = true;
      },
      deadlineMs: SHUTDOWN_TURN_DRAIN_MS,
    },
  ]);
  expect(finished).toBe(true);
});
