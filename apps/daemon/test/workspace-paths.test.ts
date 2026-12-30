import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { READONLY_EXPORT_MARKER } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertLocalRepoAccessible,
  baseRepoDirFromCommonGitDir,
  CONV_DIR_PATTERN,
  hasGitRepoOrBare,
  isBareish,
  isProjectCloneDir,
  isReadonlyExportDir,
  isScratchDir,
  isWorktreeDir,
  lastWorkspaceActivity,
  repoLabel,
  SCRATCH_MARKER,
} from '../src/workspace/paths.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-ws-paths-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('workspace/paths', () => {
  it('matches conversation directory patterns', () => {
    expect(CONV_DIR_PATTERN.test('123e4567-e89b-12d3-a456-426614174000')).toBe(true);
    expect(CONV_DIR_PATTERN.test('A12345678901234567890')).toBe(true);
    expect(CONV_DIR_PATTERN.test('short')).toBe(false);
  });

  it('detects worktree, project clone, scratch, readonly export, and bareish directories', () => {
    const dir = makeTempDir();
    expect(isWorktreeDir(dir)).toBe(false);
    expect(isProjectCloneDir(dir)).toBe(false);
    expect(isScratchDir(dir)).toBe(false);
    expect(isReadonlyExportDir(dir)).toBe(false);
    expect(isBareish(dir)).toBe(false);

    writeFileSync(join(dir, SCRATCH_MARKER), '1');
    expect(isScratchDir(dir)).toBe(true);

    writeFileSync(join(dir, READONLY_EXPORT_MARKER), '1');
    mkdirSync(join(dir, 'repo'));
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    expect(isReadonlyExportDir(dir)).toBe(true);
    expect(isProjectCloneDir(dir)).toBe(true);
    expect(isBareish(dir)).toBe(true);

    mkdirSync(join(dir, '.git'));
    expect(isWorktreeDir(dir)).toBe(true);
    expect(isScratchDir(dir)).toBe(false);

    const wtDir = makeTempDir();
    const targetGitDir = makeTempDir();
    writeFileSync(join(wtDir, '.git'), `gitdir: ${targetGitDir}\n`);
    expect(isWorktreeDir(wtDir)).toBe(true);

    const brokenWtDir = makeTempDir();
    writeFileSync(join(brokenWtDir, '.git'), 'gitdir: ./does-not-exist\n');
    expect(isWorktreeDir(brokenWtDir)).toBe(false);
  });

  it('resolves base repo dir from common git dir and formats repo labels', () => {
    expect(baseRepoDirFromCommonGitDir('/tmp/my-repo/.git')).toBe('/tmp/my-repo');
    expect(baseRepoDirFromCommonGitDir('/tmp/my-repo.git')).toBe('/tmp/my-repo.git');

    expect(repoLabel('https://github.com/cairn-workspace/cairn.git')).toBe('cairn-workspace/cairn');
    expect(repoLabel('https://example.com/git/org/app.git/')).toBe('org/app');
    expect(repoLabel('/local/not-a-url')).toBe('/local/not-a-url');
  });

  it('validates local repo accessibility and formats unreachable messages', async () => {
    const missing = join(makeTempDir(), 'missing');
    await expect(assertLocalRepoAccessible(missing)).rejects.toMatchObject({
      reason: 'not_found',
    });

    const filePath = join(makeTempDir(), 'plain.txt');
    writeFileSync(filePath, 'hello');
    await expect(assertLocalRepoAccessible(filePath)).rejects.toMatchObject({
      reason: 'not_directory',
    });

    const emptyDir = makeTempDir();
    await expect(assertLocalRepoAccessible(emptyDir)).rejects.toMatchObject({
      reason: 'not_git',
    });
  });

  it('returns workspace activity mtime or 0 for missing directories', async () => {
    const dir = makeTempDir();
    expect(await lastWorkspaceActivity(dir)).toBeGreaterThan(0);
    expect(await lastWorkspaceActivity(join(dir, 'nope'))).toBe(0);
  });

  it('detects git repos and bare directories independently via hasGitRepoOrBare', () => {
    const emptyDir = makeTempDir();
    expect(hasGitRepoOrBare(emptyDir)).toBe(false);

    const gitOnlyDir = makeTempDir();
    mkdirSync(join(gitOnlyDir, '.git'));
    expect(hasGitRepoOrBare(gitOnlyDir)).toBe(true);

    const bareOnlyDir = makeTempDir();
    writeFileSync(join(bareOnlyDir, 'HEAD'), 'ref: refs/heads/main\n');
    expect(hasGitRepoOrBare(bareOnlyDir)).toBe(true);
  });

  it('prefers newer git HEAD commit time over directory mtime in lastWorkspaceActivity', async () => {
    const repoDir = makeTempDir();
    execFileSync('git', ['init', '-q'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir });
    writeFileSync(join(repoDir, 'file.txt'), 'hello\n');
    execFileSync('git', ['add', 'file.txt'], { cwd: repoDir });
    const commitIso = '2026-06-15T12:00:00Z';
    const commitMs = Date.parse(commitIso);
    execFileSync('git', ['commit', '-q', '-m', 'init'], {
      cwd: repoDir,
      env: { ...process.env, GIT_AUTHOR_DATE: commitIso, GIT_COMMITTER_DATE: commitIso },
    });
    const oldTime = new Date('2020-01-01T00:00:00Z');
    utimesSync(repoDir, oldTime, oldTime);

    const activity = await lastWorkspaceActivity(repoDir);
    expect(activity).toBe(commitMs);
  });
});
