import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OarPreparingStep } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { createDaemonLogger } from '../src/machine/log.js';
import { prepareWorktreeWorkspace } from '../src/workspace/prepare.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'cairn-ws-prep-steps-'): string {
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

function initOriginAndLocal(): { localDir: string } {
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
  return { localDir };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace/prepare preparing steps', () => {
  it('reports fetching, worktree, and dependencies in order for new and reused worktrees', async () => {
    const { localDir } = initOriginAndLocal();
    const workspacesRoot = makeTempDir('cairn-ws-root-');
    const ctx = {
      logger: createDaemonLogger({ level: 'silent' }),
      hookTimeoutMs: 5_000,
      withProjectLock: async <T>(_projectId: string, fn: () => Promise<T>) => fn(),
    };

    const firstSteps: OarPreparingStep[] = [];
    await prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-1',
      conversationId: 'conv-1',
      cloneUrl: localDir,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
      onPreparingStep: (step) => firstSteps.push(step),
    });
    expect(firstSteps).toEqual(['fetching', 'worktree', 'dependencies']);

    const secondSteps: OarPreparingStep[] = [];
    await prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-1',
      conversationId: 'conv-1',
      cloneUrl: localDir,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
      onPreparingStep: (step) => secondSteps.push(step),
    });
    expect(secondSteps).toEqual(['fetching', 'worktree', 'dependencies']);
  });

  it('reports fetching and worktree for readonly exports', async () => {
    const { localDir } = initOriginAndLocal();
    const workspacesRoot = makeTempDir('cairn-ws-root-');
    const ctx = {
      logger: createDaemonLogger({ level: 'silent' }),
      hookTimeoutMs: 5_000,
      withProjectLock: async <T>(_projectId: string, fn: () => Promise<T>) => fn(),
    };

    const steps: OarPreparingStep[] = [];
    await prepareWorktreeWorkspace(ctx, {
      projectId: 'proj-1',
      conversationId: 'conv-ro',
      cloneUrl: localDir,
      repoKind: 'local',
      baseBranch: 'main',
      workspacesRoot,
      credentials: null,
      readonly: true,
      onPreparingStep: (step) => steps.push(step),
    });
    expect(steps).toEqual(['fetching', 'worktree']);
  });
});
