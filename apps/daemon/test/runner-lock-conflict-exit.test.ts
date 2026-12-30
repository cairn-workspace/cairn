import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runForeground } from '../src/cli.js';
import { testTempDir } from './test-temp-dir.js';

vi.mock('../src/machine/shell-env.js', () => ({ ensureDaemonShellEnv: async () => {} }));

afterEach(() => {
  process.exitCode = undefined;
  vi.unstubAllEnvs();
});

test('a runner refused by a live holder exits non-zero so the service manager retries', async () => {
  const home = testTempDir('runner-conflict-');
  writeFileSync(join(home, 'runner.lock'), JSON.stringify({ pid: process.ppid }));
  vi.stubEnv('CAIRN_HOME', home);
  const connectRunner = vi.fn();

  await runForeground(
    { workspacesDir: join(home, 'workspaces'), server: 'http://127.0.0.1:0' },
    { connectRunner, lockWaitMs: 200 },
  );

  expect(connectRunner).not.toHaveBeenCalled();
  expect(process.exitCode).toBe(1);
});
