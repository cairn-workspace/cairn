import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  nextBackoffMs,
  runSupervisor,
  waitForOtherRunnerToExit,
} from '../src/machine/supervisor.js';

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('supervisor interruptible backoff and healthy-run reset', () => {
  test('interrupts backoff sleep immediately on SIGTERM and clears daemon.json', async () => {
    const home = makeTestTempDir('cairn-sup-backoff-');
    tempDirs.push(home);
    const fakeCli = join(home, 'fake-cli.mjs');
    writeFileSync(fakeCli, 'process.exit(1);\n');

    const supPromise = runSupervisor({ home, runnerArgv: [], cliPath: fakeCli });
    await new Promise((resolve) => setTimeout(resolve, 1_300));
    const startedStop = Date.now();
    process.emit('SIGTERM');
    await supPromise;
    expect(Date.now() - startedStop).toBeLessThan(800);
    expect(existsSync(join(home, 'daemon.json'))).toBe(false);
  });

  test('waitForOtherRunnerToExit wakes immediately when AbortSignal aborts', async () => {
    const home = makeTestTempDir('cairn-sup-wait-');
    tempDirs.push(home);
    mkdirSync(home, { recursive: true });
    writeFileSync(
      join(home, 'runner.lock'),
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
    );
    const ac = new AbortController();
    let stopping = false;
    const started = Date.now();
    setTimeout(() => {
      stopping = true;
      ac.abort();
    }, 50);
    await waitForOtherRunnerToExit(home, () => stopping, 10_000, ac.signal);
    expect(Date.now() - started).toBeLessThan(800);
  });

  test('resets backoff to initial 1000ms after a healthy run duration', () => {
    expect(nextBackoffMs(16_000, 500)).toBe(30_000);
    expect(nextBackoffMs(30_000, 30_000)).toBe(1_000);
    expect(nextBackoffMs(30_000, 60_000)).toBe(1_000);
  });
});
