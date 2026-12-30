import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  acquireRunnerLock,
  acquireRunnerLockWaiting,
  readRunnerLockPid,
  releaseRunnerLock,
  runnerAlreadyServingMessage,
  runnerLockHeldByOther,
} from '../src/node/runner-lock.js';

const dirs: string[] = [];
function home(): string {
  const dir = makeTestTempDir('runner-lock-') as string;
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

describe('the per-home runner lock', () => {
  test('a live runner pid refuses the next process with its pid', () => {
    const dir = home();
    writeFileSync(join(dir, 'runner.lock'), JSON.stringify({ pid: process.ppid }));

    const result = acquireRunnerLock(dir);

    expect(result).toEqual({ acquired: false, pid: process.ppid });
    expect(runnerLockHeldByOther(dir)).toBe(process.ppid);
    expect(runnerAlreadyServingMessage(process.ppid)).toContain(String(process.ppid));
  });

  test.skipIf(process.platform !== 'linux' && process.platform !== 'darwin')(
    'a pid recycled by an unrelated process after a crash does not hold the lock',
    () => {
      const dir = home();
      writeFileSync(
        join(dir, 'runner.lock'),
        JSON.stringify({ pid: process.ppid, startToken: 'a-previous-boot:1' }),
      );

      expect(runnerLockHeldByOther(dir)).toBeNull();
      expect(acquireRunnerLock(dir)).toEqual({ acquired: true });
      expect(readRunnerLockPid(dir)).toBe(process.pid);
    },
  );

  test('a stale lock is reclaimed', () => {
    const dir = home();
    writeFileSync(join(dir, 'runner.lock'), JSON.stringify({ pid: 2_147_483_647 }));

    expect(runnerLockHeldByOther(dir)).toBeNull();
    expect(acquireRunnerLock(dir)).toEqual({ acquired: true });
    expect(readRunnerLockPid(dir)).toBe(process.pid);
  });

  test('releasing this process lock frees the home for the next runner', () => {
    const dir = home();
    expect(acquireRunnerLock(dir)).toEqual({ acquired: true });
    releaseRunnerLock(dir);

    expect(readRunnerLockPid(dir)).toBeNull();
    writeFileSync(join(dir, 'runner.lock'), JSON.stringify({ pid: process.ppid }));
    expect(acquireRunnerLock(dir)).toEqual({ acquired: false, pid: process.ppid });
    expect(readFileSync(join(dir, 'runner.lock'), 'utf8')).toContain(String(process.ppid));
  });

  test('concurrent multi-process acquireRunnerLock admits exactly one winner', async () => {
    const dir = home();
    const lockUrl = new URL('../src/node/runner-lock.ts', import.meta.url).href;
    const tsxCli = fileURLToPath(
      new URL('../../../node_modules/tsx/dist/cli.mjs', import.meta.url),
    );
    const script = `
      import { acquireRunnerLock, releaseRunnerLock } from ${JSON.stringify(lockUrl)};
      (async () => {
        const res = acquireRunnerLock(${JSON.stringify(dir)});
        console.log(JSON.stringify({ pid: process.pid, res }));
        if (res.acquired) {
          await new Promise((r) => setTimeout(r, 400));
          releaseRunnerLock(${JSON.stringify(dir)});
        }
      })();
    `;
    const runChild = () =>
      new Promise<{ pid: number; res: { acquired: boolean; pid?: number } }>((ok, fail) => {
        const child = spawn(process.execPath, [tsxCli, '-e', script], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        child.on('error', fail);
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => {
          out += d.toString();
        });
        child.stderr.on('data', (d) => {
          err += d.toString();
        });
        child.on('exit', (code) => {
          if (code !== 0) return fail(new Error(`child exited ${code}: ${err}`));
          const lines = out.trim().split('\n').filter(Boolean);
          ok(JSON.parse(lines[lines.length - 1] ?? '{}'));
        });
      });

    const results = await Promise.all([runChild(), runChild(), runChild(), runChild()]);
    expect(results.filter((r) => r.res.acquired)).toHaveLength(1);
    expect(results.filter((r) => !r.res.acquired)).toHaveLength(3);
  });
});

describe('waiting for a holder that is still exiting', () => {
  test('takes over once the old runner is gone', async () => {
    const dir = home();
    const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 400)']);
    writeFileSync(join(dir, 'runner.lock'), JSON.stringify({ pid: holder.pid }));
    await new Promise((resolve) => holder.once('spawn', resolve));

    const result = await acquireRunnerLockWaiting(dir, { timeoutMs: 10_000, pollMs: 50 });

    expect(result).toEqual({ acquired: true });
    expect(readRunnerLockPid(dir)).toBe(process.pid);
  });

  test('reports the holder when it never leaves', async () => {
    const dir = home();
    writeFileSync(join(dir, 'runner.lock'), JSON.stringify({ pid: process.ppid }));

    const result = await acquireRunnerLockWaiting(dir, { timeoutMs: 150, pollMs: 30 });

    expect(result).toEqual({ acquired: false, pid: process.ppid });
  });
});
