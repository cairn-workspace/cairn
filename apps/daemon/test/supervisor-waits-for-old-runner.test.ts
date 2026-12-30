import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { waitForOtherRunnerToExit } from '../src/machine/supervisor.js';
import { testTempDir } from './test-temp-dir.js';

test('a replacement runner refused by a slow-to-exit old runner is retried once the old one is gone, not abandoned', async () => {
  const home = testTempDir('supervisor-old-runner-');
  const oldRunner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  writeFileSync(join(home, 'runner.lock'), JSON.stringify({ pid: oldRunner.pid }));
  let settled = false;
  const waiting = waitForOtherRunnerToExit(home, () => false, 20).then(() => {
    settled = true;
  });

  await new Promise((resolve) => setTimeout(resolve, 150));
  expect(settled).toBe(false);

  oldRunner.kill('SIGKILL');
  await waiting;
  expect(settled).toBe(true);
});

test('a stopping supervisor stops waiting for the old runner', async () => {
  const home = testTempDir('supervisor-stop-');
  const oldRunner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  writeFileSync(join(home, 'runner.lock'), JSON.stringify({ pid: oldRunner.pid }));
  let stopping = false;
  const waiting = waitForOtherRunnerToExit(home, () => stopping, 20);

  stopping = true;
  await waiting;
  oldRunner.kill('SIGKILL');
});
