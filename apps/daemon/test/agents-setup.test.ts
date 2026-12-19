import { execFileSync, spawnSync } from 'node:child_process';
import {
  accessSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { runWorkspaceHook } from '../src/workspace-hooks.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
const roots: string[] = [];

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killStubTree(pidFile: string): number[] {
  let pids: number[] = [];
  try {
    pids = readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number);
  } catch {
    return pids;
  }
  for (const pid of pids) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, 'SIGKILL');
      } catch {}
    }
  }
  return pids;
}

async function settle(pids: number[]): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (pids.some(alive) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

afterEach(async () => {
  const errors: unknown[] = [];
  for (const root of roots.splice(0)) {
    try {
      await settle(killStubTree(join(realpathSync(root), 'stub-pids')));
    } catch (error) {
      errors.push(error);
    } finally {
      try {
        releaseTestTempDir(root);
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length) throw new AggregateError(errors, 'agents-setup fixture cleanup failed');
});

function fixture(overrides: NodeJS.ProcessEnv = {}, stubs = ['corepack', 'pnpm', 'git']) {
  const allocated = makeTestTempDir('agents-setup-');
  roots.push(allocated);
  const root = realpathSync(allocated);
  const clone = join(root, 'clone');
  const bin = join(root, 'bin');
  const home = join(root, 'home with spaces');
  const log = join(root, 'commands.jsonl');
  const pids = join(root, 'stub-pids');
  mkdirSync(bin);
  mkdirSync(home);
  const env = {
    ...process.env,
    HOME: home,
    HUSKY: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_AUTHOR_NAME: 'Setup Test',
    GIT_AUTHOR_EMAIL: 'setup@example.com',
    GIT_COMMITTER_NAME: 'Setup Test',
    GIT_COMMITTER_EMAIL: 'setup@example.com',
    CAIRN_TEST_LOG: log,
    CAIRN_TEST_PIDS: pids,
    CAIRN_TEST_GIT: realGit,
    ...overrides,
  };
  execFileSync(realGit, ['clone', '--shared', '--quiet', '--sparse', repo, clone], { env });
  execFileSync(realGit, ['sparse-checkout', 'set', '.agents'], { cwd: clone, env });
  mkdirSync(join(clone, '.agents'), { recursive: true });
  for (const name of ['setup', 'resume']) {
    copyFileSync(join(repo, '.agents', name), join(clone, '.agents', name));
  }
  execFileSync(realGit, ['add', '.agents/setup', '.agents/resume'], { cwd: clone, env });
  execFileSync(realGit, ['commit', '--quiet', '--allow-empty', '-m', 'ops(2276): setup fixture'], {
    cwd: clone,
    env,
  });
  writeFileSync(log, '');
  for (const name of stubs) {
    const stubPath = join(bin, name);
    const scriptPath = `${stubPath}.mjs`;
    writeFileSync(
      scriptPath,
      String.raw`
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.CAIRN_TEST_PIDS, process.pid + '\n');
const command = ${JSON.stringify(name)};
const args = process.argv.slice(2);
if (command === 'git' && args[0] !== 'fetch') {
  const result = spawnSync(process.env.CAIRN_TEST_GIT, args, { stdio: 'inherit' });
  process.exit(result.status ?? 1);
}
appendFileSync(process.env.CAIRN_TEST_LOG, JSON.stringify({
  command, args, cwd: process.cwd(), browsers: process.env.PLAYWRIGHT_BROWSERS_PATH,
}) + '\n');
if (command === 'git') {
  if (process.env.CAIRN_TEST_FETCH_GRANDCHILD) {
    spawnSync('sh', ['-c', 'sleep 30 &'], { stdio: 'inherit' });
    if (process.env.CAIRN_TEST_FETCH_GRANDCHILD === 'hang') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    process.exit(0);
  }
  if (process.env.CAIRN_TEST_FETCH_HANG === '1') Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  process.exit(Number(process.env.CAIRN_TEST_FETCH_EXIT || 0));
}
if (command === 'corepack') process.exit(Number(process.env.CAIRN_TEST_COREPACK_EXIT || 0));
if (args[0] === 'install') process.exit(Number(process.env.CAIRN_TEST_INSTALL_EXIT || 0));
if (args.join(' ') === 'exec playwright install chromium') process.exit(Number(process.env.CAIRN_TEST_BROWSER_EXIT || 0));
process.exit(1);
`,
      'utf8',
    );
    writeFileSync(
      stubPath,
      `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
      { mode: 0o755 },
    );
  }
  const runEnv: NodeJS.ProcessEnv = {
    ...env,
    PATH: stubs.includes('pnpm') ? `${bin}:${process.env.PATH}` : `${bin}:/usr/bin:/bin`,
  };
  return {
    clone,
    home,
    runEnv,
    run(name: string) {
      return spawnSync(join(clone, '.agents', name), [], {
        cwd: home,
        env: runEnv,
        encoding: 'utf8',
        timeout: 12_000,
      });
    },
    commands() {
      return readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map(
          (line) =>
            JSON.parse(line) as {
              command: string;
              args: string[];
              cwd: string;
              browsers?: string;
            },
        );
    },
    status() {
      return execFileSync(realGit, ['status', '--porcelain'], {
        cwd: clone,
        env,
        encoding: 'utf8',
      });
    },
  };
}

test('setup is executable, installs dependencies twice without Git hooks and leaves a fresh clone clean', () => {
  accessSync(join(repo, '.agents/setup'), constants.X_OK);
  const f = fixture({ PLAYWRIGHT_BROWSERS_PATH: '/unused-cache' });
  for (let run = 0; run < 2; run += 1) {
    const result = f.run('setup');
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(f.clone, '.husky'))).toBe(false);
    expect(f.status()).toBe('');
  }
  const commands = f.commands();
  expect(commands.map(({ command, args }) => [command, ...args])).toEqual(
    Array.from({ length: 2 }, () => [
      ['pnpm', 'install', '--frozen-lockfile'],
      ['pnpm', 'exec', 'playwright', 'install', 'chromium'],
    ]).flat(),
  );
  expect(commands.every(({ cwd }) => cwd === f.clone)).toBe(true);
  expect(
    commands.filter(({ args }) => args.includes('playwright')).map(({ browsers }) => browsers),
  ).toEqual(Array(2).fill(join(f.home, '.cache/ms-playwright')));
});

test('setup skips corepack conflict when pnpm is already in PATH', () => {
  const f = fixture({ PLAYWRIGHT_BROWSERS_PATH: '/unused-cache', CAIRN_TEST_COREPACK_EXIT: '2' });
  const result = f.run('setup');
  expect(result.status, result.stderr).toBe(0);
  expect(f.commands().map(({ command, args }) => [command, ...args])).toEqual([
    ['pnpm', 'install', '--frozen-lockfile'],
    ['pnpm', 'exec', 'playwright', 'install', 'chromium'],
  ]);
});

test('setup runs corepack enable when pnpm is missing from PATH and fails if corepack fails', () => {
  const f = fixture({ CAIRN_TEST_COREPACK_EXIT: '2' }, ['corepack', 'git']);
  const result = f.run('setup');
  expect(result.status).toBe(2);
  expect(f.commands().map(({ command, args }) => [command, ...args])).toEqual([
    ['corepack', 'enable'],
  ]);
});

test('setup skips corepack when the Node runtime no longer ships it', () => {
  const f = fixture({ PLAYWRIGHT_BROWSERS_PATH: '/unused-cache' }, ['pnpm', 'git']);
  const result = f.run('setup');
  expect(result.status, result.stderr).toBe(0);
  expect(f.commands().map(({ command, args }) => [command, ...args])).toEqual([
    ['pnpm', 'install', '--frozen-lockfile'],
    ['pnpm', 'exec', 'playwright', 'install', 'chromium'],
  ]);
});

test('setup contains no backgrounding or server launch commands', () => {
  const result = spawnSync(
    'grep',
    ['-En', '&|nohup|setsid|pnpm dev', join(repo, '.agents/setup')],
    {
      encoding: 'utf8',
    },
  );
  expect(result.status, result.stdout + result.stderr).toBe(1);
});

test.each([{ CAIRN_TEST_INSTALL_EXIT: '3' }, { CAIRN_TEST_BROWSER_EXIT: '4' }])(
  'setup fails rather than reporting incomplete setup as ready: %j',
  (env) => {
    const f = fixture(env);
    expect(f.run('setup').status).toBeGreaterThan(0);
  },
);

test.each([
  {},
  { CAIRN_TEST_FETCH_EXIT: '2' },
  { CAIRN_TEST_INSTALL_EXIT: '3' },
  { CAIRN_TEST_FETCH_EXIT: '2', CAIRN_TEST_INSTALL_EXIT: '3' },
])('resume fetches and installs offline without blocking the session: %j', (env) => {
  const f = fixture(env);
  const start = performance.now();
  const result = f.run('resume');
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(performance.now() - start).toBeLessThan(10_000);
  expect(f.commands().map(({ command, args, cwd }) => ({ command, args, cwd }))).toEqual([
    { command: 'git', args: ['fetch'], cwd: f.clone },
    { command: 'pnpm', args: ['install', '--frozen-lockfile', '--offline'], cwd: f.clone },
  ]);
  expect(f.status()).toBe('');
});

test('resume stops a stalled fetch within the shared ten-second budget and exits zero', () => {
  const f = fixture({ CAIRN_TEST_FETCH_HANG: '1' });
  const start = performance.now();
  const result = f.run('resume');
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
  expect(performance.now() - start).toBeLessThan(10_000);
  expect(f.commands().map(({ command }) => command)).toEqual(['git']);
}, 15_000);

test.each(['exit', 'hang'])(
  'resume through the real hook runner finishes in budget when fetch leaves a grandchild holding the output pipe (%s)',
  async (mode) => {
    const f = fixture({ CAIRN_TEST_FETCH_GRANDCHILD: mode });
    for (const [key, value] of Object.entries(f.runEnv)) vi.stubEnv(key, value);
    try {
      const note = await runWorkspaceHook({
        cwd: f.clone,
        name: 'resume',
        credentials: null,
        timeoutMs: 30_000,
        log: () => {},
      });
      expect(note?.status).toBe('ok');
      expect(note?.ms).toBeLessThan(10_000);
    } finally {
      vi.unstubAllEnvs();
    }
  },
  35_000,
);
