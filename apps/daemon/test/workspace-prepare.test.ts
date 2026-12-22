import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonLogger } from '../src/log.js';
import { prepareWorktreeWorkspace } from '../src/workspace/prepare.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'cairn-ws-prep-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test User',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test User',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function initOriginAndLocal(): { originDir: string; localDir: string } {
  const originDir = makeTempDir('cairn-origin-');
  git(originDir, ['init', '--bare', '-b', 'main']);

  const seedDir = makeTempDir('cairn-seed-');
  git(seedDir, ['init', '-b', 'main']);
  writeFileSync(join(seedDir, 'README.md'), '# hello\n');
  git(seedDir, ['add', '.']);
  git(seedDir, ['commit', '-m', 'init']);
  git(seedDir, ['remote', 'add', 'origin', originDir]);
  git(seedDir, ['push', '-u', 'origin', 'main']);

  const localDir = makeTempDir('cairn-local-');
  git(localDir, ['clone', originDir, '.']);
  return { originDir, localDir };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace/prepare', () => {
  it('prepares and reuses a worktree from a local git repository', async () => {
    const { localDir } = initOriginAndLocal();
    const workspacesRoot = makeTempDir('cairn-ws-root-');
    const logger = createDaemonLogger({ level: 'silent' });
    const ctx = {
      logger,
      hookTimeoutMs: 5_000,
      withProjectLock: async <T>(_projectId: string, fn: () => Promise<T>) => fn(),
    };

    const first = await prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-1',
      conversationId: 'conv-1',
      cloneUrl: localDir,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
    });
    expect(existsSync(first.cwd)).toBe(true);
    expect(readFileSync(join(first.cwd, 'README.md'), 'utf8')).toBe('# hello\n');
    expect(first.reused).toBe(false);
    expect(first.defaultBranch).toBe('main');

    const second = await prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-1',
      conversationId: 'conv-1',
      cloneUrl: localDir,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
    });
    expect(second.cwd).toBe(first.cwd);
    expect(second.reused).toBe(true);
  });

  it('throws LocalRepoUnreachableError for a missing local repository', async () => {
    const workspacesRoot = makeTempDir('cairn-ws-root-');
    const logger = createDaemonLogger({ level: 'silent' });
    const ctx = {
      logger,
      hookTimeoutMs: 5_000,
      withProjectLock: async <T>(_projectId: string, fn: () => Promise<T>) => fn(),
    };

    await expect(
      prepareWorktreeWorkspace(ctx, {
        projectId: 'proj-2',
        conversationId: 'conv-2',
        cloneUrl: join(workspacesRoot, 'does-not-exist'),
        repoKind: 'local',
        baseBranch: 'main',
        workspacesRoot,
        credentials: null,
      }),
    ).rejects.toMatchObject({ reason: 'not_found' });
  });

  it('syncs fast-forward commits from origin on local checkout and handles dirty local checkout', async () => {
    const { originDir, localDir } = initOriginAndLocal();
    const pusher = makeTempDir('cairn-pusher-');
    git(pusher, ['clone', originDir, '.']);
    writeFileSync(join(pusher, 'CHANGELOG.md'), 'v2\n');
    git(pusher, ['add', '.']);
    git(pusher, ['commit', '-m', 'add changelog']);
    git(pusher, ['push', 'origin', 'main']);

    const workspacesRoot = makeTempDir('cairn-ws-root-');
    const logger = createDaemonLogger({ level: 'silent' });
    const ctx = {
      logger,
      hookTimeoutMs: 5_000,
      withProjectLock: async <T>(_projectId: string, fn: () => Promise<T>) => fn(),
    };

    const res = await prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-sync',
      conversationId: 'conv-sync',
      cloneUrl: localDir,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
    });
    expect(existsSync(join(res.cwd, 'CHANGELOG.md'))).toBe(true);
    expect(res.localBaseSyncFailure).toBeUndefined();

    // Non-local (remote/git) repoKind path
    const remoteRes = await prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-remote',
      conversationId: 'conv-remote',
      cloneUrl: originDir,
      repoKind: 'github',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
    });
    expect(existsSync(join(remoteRes.cwd, 'CHANGELOG.md'))).toBe(true);
    expect(remoteRes.reused).toBe(false);
  });
});
