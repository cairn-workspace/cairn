import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { WORKSPACE_MARKERS } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { createDaemonLogger } from '../src/machine/log.js';
import { isTaskOwnedBranch, runGitOk } from '../src/workspace/git/index.js';
import { resolveRemoteShipLanding } from '../src/workspace/git-receipt/remote-landing.js';
import {
  listWorktreeSummaries,
  removeWorktreeById,
  WorktreeSizeCache,
} from '../src/workspace/worktree-catalog.js';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function setupRepoWithWorktree(prefix: string, convId: string, projectId = 'proj-1') {
  const root = makeTestTempDir('cairn-wt-cat-');
  temps.push(root);
  const remote = join(root, 'remote.git');
  const workspacesRoot = join(root, 'workspaces');
  const baseRepo = join(workspacesRoot, projectId, 'repo');
  const worktreeDir = join(workspacesRoot, convId);
  mkdirSync(join(workspacesRoot, projectId), { recursive: true });
  await runGitOk(['init', '--bare', '-b', 'main', remote]);
  await runGitOk(['clone', remote, baseRepo]);
  await runGitOk(['config', 'user.name', 'Test'], { cwd: baseRepo });
  await runGitOk(['config', 'user.email', 'test@example.com'], { cwd: baseRepo });
  writeFileSync(join(baseRepo, 'README.md'), 'hello\n');
  await runGitOk(['add', 'README.md'], { cwd: baseRepo });
  await runGitOk(['commit', '-m', 'init'], { cwd: baseRepo });
  await runGitOk(['push', '-u', 'origin', 'main'], { cwd: baseRepo });
  const branch = `${prefix}/task-${convId}`;
  await runGitOk(['worktree', 'add', '-b', branch, worktreeDir, 'main'], { cwd: baseRepo });
  await runGitOk(['config', 'user.name', 'Test'], { cwd: worktreeDir });
  await runGitOk(['config', 'user.email', 'test@example.com'], { cwd: worktreeDir });
  return { root, remote, workspacesRoot, baseRepo, worktreeDir, branch, projectId };
}

describe('custom branch prefix recognition (#6370)', () => {
  test('isTaskOwnedBranch recognizes default and matching custom task branch prefixes only', () => {
    expect(isTaskOwnedBranch('cairn/task-abc123')).toBe(true);
    expect(isTaskOwnedBranch('cairn/conv-abc123')).toBe(true);
    expect(isTaskOwnedBranch('alex/dev/task-abc123', 'alex/dev/task-abc123')).toBe(true);
    expect(isTaskOwnedBranch('alex/dev/task-abc123', 'other/task-abc123')).toBe(false);
    expect(isTaskOwnedBranch('main', 'main')).toBe(false);
    expect(isTaskOwnedBranch('feature/login')).toBe(false);
  });

  test('resolveRemoteShipLanding rejects sibling branches with custom task prefix', async () => {
    const convId = 'aaaaaaaaaaaaaaaaaaaaa';
    const { worktreeDir, branch } = await setupRepoWithWorktree('alex/team', convId);
    const sha = await runGitOk(['rev-parse', 'HEAD'], { cwd: worktreeDir });
    const landed = await resolveRemoteShipLanding({
      cwd: worktreeDir,
      taskBranch: branch,
      targetBranch: 'main',
      customInstruction: true,
      headSha: sha,
      beforeRefs: new Map(),
      afterRefs: new Map([['alex/team/task-other-session', sha]]),
      customOutcome: null,
    });
    expect(landed).toBeNull();
  });
});

describe('worktree catalog listing and safe removal (#6370)', () => {
  const logger = createDaemonLogger({ level: 'silent' });

  test('lists worktree with size, running, and onlyHere flags', async () => {
    const convId = 'bbbbbbbbbbbbbbbbbbbbb';
    const { workspacesRoot, worktreeDir, branch, projectId } = await setupRepoWithWorktree(
      'alex',
      convId,
    );
    writeFileSync(join(worktreeDir, 'dirty.txt'), 'uncommitted data');
    const sizeCache = new WorktreeSizeCache();

    const idle = await listWorktreeSummaries({
      workspacesRoot,
      activeSessionIds: new Set(),
      sizeCache,
      measureSizes: true,
    });
    expect(idle).toHaveLength(1);
    expect(idle[0]).toMatchObject({
      id: convId,
      projectId,
      branch,
      running: false,
      onlyHere: true,
    });
    expect(idle[0]?.sizeBytes).toBeGreaterThan(0);

    const active = await listWorktreeSummaries({
      workspacesRoot,
      activeSessionIds: new Set([convId]),
      sizeCache,
      measureSizes: false,
    });
    expect(active[0]?.running).toBe(true);
    expect(active[0]?.sizeBytes).toBe(idle[0]?.sizeBytes);
  });

  test('refuses to remove a running worktree and rejects invalid ids', async () => {
    const convId = 'ccccccccccccccccccccc';
    const { workspacesRoot, worktreeDir } = await setupRepoWithWorktree('alex', convId);

    const bad = await removeWorktreeById({
      workspacesRoot,
      worktreeId: '../escape',
      activeSessionIds: new Set(),
      logger,
    });
    expect(bad).toEqual({ status: 'not_found' });

    const refused = await removeWorktreeById({
      workspacesRoot,
      worktreeId: convId,
      activeSessionIds: new Set([convId]),
      logger,
    });
    expect(refused.status).toBe('running');
    expect(existsSync(worktreeDir)).toBe(true);
  });

  test('saves dirty changes before removing an idle worktree', async () => {
    const convId = 'ddddddddddddddddddddd';
    const { workspacesRoot, worktreeDir } = await setupRepoWithWorktree('alex', convId);
    writeFileSync(join(worktreeDir, 'README.md'), 'edited\n');
    writeFileSync(join(worktreeDir, 'untracked.txt'), 'keep me\n');

    const res = await removeWorktreeById({
      workspacesRoot,
      worktreeId: convId,
      activeSessionIds: new Set(),
      logger,
    });
    expect(res).toEqual({ status: 'removed' });
    expect(existsSync(worktreeDir)).toBe(false);

    const archiveDir = join(workspacesRoot, WORKSPACE_MARKERS.archivedDir);
    expect(existsSync(archiveDir)).toBe(true);
    const archivedFiles = readdirSync(archiveDir).join(',');
    expect(archivedFiles).toContain(convId);
  });

  test('onlyIfClean refuses uncommitted or unpushed worktrees and archives clean pushed ones', async () => {
    const convId = 'eeeeeeeeeeeeeeeeeeeee';
    const { workspacesRoot, worktreeDir, branch } = await setupRepoWithWorktree('alex', convId);

    writeFileSync(join(worktreeDir, 'README.md'), 'uncommitted\n');
    const dirtyRes = await removeWorktreeById({
      workspacesRoot,
      worktreeId: convId,
      activeSessionIds: new Set(),
      logger,
      onlyIfClean: true,
    });
    expect(dirtyRes.status).toBe('dirty');
    expect(existsSync(worktreeDir)).toBe(true);

    await runGitOk(['add', 'README.md'], { cwd: worktreeDir });
    await runGitOk(['commit', '-m', 'local commit'], { cwd: worktreeDir });
    const unpushedRes = await removeWorktreeById({
      workspacesRoot,
      worktreeId: convId,
      activeSessionIds: new Set(),
      logger,
      onlyIfClean: true,
    });
    expect(unpushedRes.status).toBe('dirty');
    expect(existsSync(worktreeDir)).toBe(true);

    await runGitOk(['push', '-u', 'origin', branch], { cwd: worktreeDir });
    const cleanRes = await removeWorktreeById({
      workspacesRoot,
      worktreeId: convId,
      activeSessionIds: new Set(),
      logger,
      onlyIfClean: true,
    });
    expect(cleanRes).toEqual({ status: 'removed' });
    expect(existsSync(worktreeDir)).toBe(false);
    const archiveDir = join(workspacesRoot, WORKSPACE_MARKERS.archivedDir);
    expect(readdirSync(archiveDir).join(',')).toContain(convId);
  });
});
