import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonLogger } from '../src/machine/log.js';
import { statePaths } from '../src/machine/state.js';
import { projectDepsTemplateDir } from '../src/workspace/deps-template.js';
import { measureDiskCleanupGroups, runDiskCleanup } from '../src/workspace/disk-cleanup.js';
import { WorkspaceManager } from '../src/workspace/index.js';

const temps: string[] = [];

afterEach(() => {
  while (temps.length > 0) {
    const dir = temps.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, {
    cwd,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
}

function setupRepoWithWorktrees() {
  const root = mkdtempSync(join(tmpdir(), 'cairn-cleanup-'));
  temps.push(root);
  const paths = statePaths(join(root, 'home'));
  mkdirSync(paths.workspacesDir, { recursive: true });
  mkdirSync(paths.teamSkillsCacheDir, { recursive: true });
  mkdirSync(paths.stepAttachmentsDir, { recursive: true });

  const remoteRepo = join(root, 'remote.git');
  mkdirSync(remoteRepo, { recursive: true });
  git(remoteRepo, 'init', '--bare');

  const seed = join(root, 'seed');
  mkdirSync(seed, { recursive: true });
  git(seed, 'init', '-b', 'main');
  writeFileSync(join(seed, 'README.md'), 'hello\n');
  git(seed, 'add', '.');
  git(seed, 'commit', '-m', 'init');
  git(seed, 'remote', 'add', 'origin', remoteRepo);
  git(seed, 'push', '-u', 'origin', 'main');

  const projectDir = join(paths.workspacesDir, 'proj-1');
  mkdirSync(projectDir, { recursive: true });
  const baseRepo = join(projectDir, 'repo');
  git(projectDir, 'clone', remoteRepo, 'repo');

  const addWorktree = (id: string, branch: string) => {
    const wtDir = join(paths.workspacesDir, id);
    git(baseRepo, 'worktree', 'add', '-b', branch, wtDir, 'origin/main');
    return wtDir;
  };

  const cleanEndedDir = addWorktree('11111111-1111-4111-8111-111111111111', 'task/clean-ended');
  writeFileSync(join(cleanEndedDir, 'big.bin'), Buffer.alloc(2 * 1024 * 1024, 1));
  git(cleanEndedDir, 'add', 'big.bin');
  git(cleanEndedDir, 'commit', '-m', 'add big');
  git(cleanEndedDir, 'push', '-u', 'origin', 'task/clean-ended');

  const dirtyEndedDir = addWorktree('22222222-2222-4222-8222-222222222222', 'task/dirty-ended');
  writeFileSync(join(dirtyEndedDir, 'uncommitted.bin'), Buffer.alloc(3 * 1024 * 1024, 2));

  const unpushedEndedDir = addWorktree(
    '33333333-3333-4333-8333-333333333333',
    'task/unpushed-ended',
  );
  writeFileSync(join(unpushedEndedDir, 'local.bin'), Buffer.alloc(4 * 1024 * 1024, 3));
  git(unpushedEndedDir, 'add', 'local.bin');
  git(unpushedEndedDir, 'commit', '-m', 'local only');

  const activeDir = addWorktree('44444444-4444-4444-8444-444444444444', 'task/active-run');
  writeFileSync(join(activeDir, 'active.bin'), Buffer.alloc(5 * 1024 * 1024, 4));
  git(activeDir, 'add', 'active.bin');
  git(activeDir, 'commit', '-m', 'active');
  git(activeDir, 'push', '-u', 'origin', 'task/active-run');

  const depsCache = projectDepsTemplateDir(paths.workspacesDir, 'proj-1');
  mkdirSync(depsCache, { recursive: true });
  writeFileSync(join(depsCache, 'cache.bin'), Buffer.alloc(2 * 1024 * 1024, 5));
  writeFileSync(join(paths.teamSkillsCacheDir, 'skill.bin'), Buffer.alloc(1 * 1024 * 1024, 6));
  writeFileSync(paths.daemonLog, Buffer.alloc(2 * 1024 * 1024, 7));
  writeFileSync(join(paths.home, 'structured-errors.jsonl'), Buffer.alloc(1 * 1024 * 1024, 8));

  return {
    paths,
    workspaces: new WorkspaceManager({ logger: createDaemonLogger({}) }),
    cleanEndedDir,
    dirtyEndedDir,
    unpushedEndedDir,
    activeDir,
    depsCache,
  };
}

describe('disk cleanup measurement and execution', () => {
  it('counts only clean ended worktrees alongside caches and logs', async () => {
    const env = setupRepoWithWorktrees();
    const groups = await measureDiskCleanupGroups({
      paths: env.paths,
      reclaimableConversationIds: [
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
        '33333333-3333-4333-8333-333333333333',
        '44444444-4444-4444-8444-444444444444',
      ],
      activeSessionIds: new Set(['44444444-4444-4444-8444-444444444444']),
    });
    const byId = new Map(groups.map((g) => [g.id, g.sizeMb]));
    expect(byId.get('worktrees')).toBe(2);
    expect(byId.get('caches')).toBe(3);
    expect(byId.get('logs')).toBe(3);
  });

  it('removes only clean ended worktrees via reclaimFinished and measures freedMb after removal', async () => {
    const env = setupRepoWithWorktrees();
    const releasedPorts: string[] = [];
    const result = await runDiskCleanup({
      paths: env.paths,
      workspaces: env.workspaces,
      groups: ['worktrees', 'caches', 'logs'],
      reclaimableConversationIds: [
        '11111111-1111-4111-8111-111111111111',
        '22222222-2222-4222-8222-222222222222',
        '33333333-3333-4333-8333-333333333333',
        '44444444-4444-4444-8444-444444444444',
      ],
      activeSessionIds: new Set(['44444444-4444-4444-8444-444444444444']),
      onWorktreeRemoved: (id) => releasedPorts.push(id),
    });

    expect(result.freedMb).toBe(8);
    expect(releasedPorts).toEqual(['11111111-1111-4111-8111-111111111111']);
    expect(existsSync(env.cleanEndedDir)).toBe(false);
    expect(existsSync(env.dirtyEndedDir)).toBe(true);
    expect(existsSync(env.unpushedEndedDir)).toBe(true);
    expect(existsSync(env.activeDir)).toBe(true);
    expect(existsSync(env.depsCache)).toBe(false);
    expect(statSync(env.paths.daemonLog).size).toBe(0);
  });
});
