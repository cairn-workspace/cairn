import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, test } from 'vitest';
import {
  baseBranchGuardEnv,
  baseGuardGitProblem,
  grantShipTurn,
  installBaseBranchGuardHooks,
  protectBaseBranch,
  revokeShipTurn,
} from '../src/workspace/base-branch-guard.js';
import { commitEnv, runGitOk } from '../src/workspace/git/index.js';
import { stubOutInheritedGitConfig } from './git-config-env.js';
import { testTempDir } from './test-temp-dir.js';

const IDENTITY = { name: 'guard-agent', email: 'guard@cairn.local' };
const SESSION = 'sess_guard_unit_0001';

function git(cwd: string, env: NodeJS.ProcessEnv, ...args: string[]) {
  return new Promise<{ code: number; stderr: string }>((resolve) => {
    execFile(
      'git',
      args,
      { cwd, env: { ...process.env, ...commitEnv(IDENTITY), ...env } },
      (error, _stdout, stderr) =>
        resolve({
          code: error === null ? 0 : typeof error.code === 'number' ? error.code : 1,
          stderr,
        }),
    );
  });
}

async function fixture() {
  const root = testTempDir('base-guard-unit-');
  const home = join(root, 'home');
  const repo = join(root, 'repo');
  const other = join(root, 'other');
  fs.mkdirSync(home, { recursive: true });
  for (const dir of [repo, other]) {
    fs.mkdirSync(dir);
    await runGitOk(['init', '-b', 'main'], { cwd: dir });
    fs.writeFileSync(join(dir, 'a.txt'), 'a\n');
    await runGitOk(['add', '-A'], { cwd: dir });
    await runGitOk(['commit', '-m', 'init'], { cwd: dir, env: commitEnv(IDENTITY) });
  }
  const worktree = join(root, 'wt');
  await runGitOk(['worktree', 'add', '-b', 'cairn/task-x', worktree], { cwd: repo });
  installBaseBranchGuardHooks(home);
  await protectBaseBranch({ home, sessionId: SESSION, repoDirs: [worktree], baseBranch: 'main' });
  const env = baseBranchGuardEnv({ home, sessionId: SESSION, parentEnv: {} });
  return { root, home, repo, other, worktree, env };
}

describe('base branch guard hooks', () => {
  beforeEach(() => {
    stubOutInheritedGitConfig();
  });

  test('refuses main in the protected repo, spares other repos and sessions without the guard env', async () => {
    const { repo, other, worktree, env } = await fixture();
    expect((await git(worktree, env, 'update-ref', 'refs/heads/main', 'HEAD')).code).not.toBe(0);
    expect((await git(repo, env, 'commit', '--allow-empty', '-m', 'x')).code).not.toBe(0);
    expect((await git(other, env, 'commit', '--allow-empty', '-m', 'unrelated')).code).toBe(0);
    expect((await git(repo, {}, 'commit', '--allow-empty', '-m', 'lane landing')).code).toBe(0);
  });

  test('a ship grant lifts the refusal and revoking it restores it', async () => {
    const { home, worktree, env } = await fixture();
    grantShipTurn(home, SESSION);
    expect((await git(worktree, env, 'update-ref', 'refs/heads/main', 'HEAD')).code).toBe(0);
    revokeShipTurn(home, SESSION);
    expect((await git(worktree, env, 'update-ref', 'refs/heads/main', 'HEAD')).code).not.toBe(0);
  });

  test("the repo's own hooks still run behind the guard", async () => {
    const { repo, worktree, env } = await fixture();
    const hooks = join(repo, '.git', 'hooks');
    fs.writeFileSync(join(hooks, 'pre-commit'), '#!/bin/sh\necho repo hook ran >&2\nexit 1\n', {
      mode: 0o755,
    });
    const result = await git(worktree, env, 'commit', '--allow-empty', '-m', 'task work');
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('repo hook ran');
  });

  test('keeps git config entries the worker environment already carries', () => {
    const merged = baseBranchGuardEnv({
      home: '/h',
      sessionId: SESSION,
      parentEnv: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' },
    });
    expect(merged.GIT_CONFIG_COUNT).toBe('4');
    expect(merged.GIT_CONFIG_KEY_1).toBe('core.hooksPath');
  });

  test('says so when git is too old or a guarded repo cannot be resolved', async () => {
    expect(baseGuardGitProblem('git version 2.30.2\n')).toContain('needs git 2.31');
    expect(baseGuardGitProblem('git version 2.31.0\n')).toBeNull();
    expect(baseGuardGitProblem('git version 3.0.1\n')).toBeNull();
    expect(baseGuardGitProblem('')).toContain('git not found');
    const { root, home } = await fixture();
    const notARepo = join(root, 'plain');
    fs.mkdirSync(notARepo);
    const protectedRepos = await protectBaseBranch({
      home,
      sessionId: SESSION,
      repoDirs: [notARepo],
      baseBranch: 'main',
    });
    expect(protectedRepos).toBe(0);
  });
});
