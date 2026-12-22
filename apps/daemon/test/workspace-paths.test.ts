import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalRepoUnreachableError, READONLY_EXPORT_MARKER } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertLocalRepoAccessible,
  baseRepoDirFromCommonGitDir,
  CONV_DIR_PATTERN,
  isBareish,
  isProjectCloneDir,
  isReadonlyExportDir,
  isScratchDir,
  isWorktreeDir,
  lastWorkspaceActivity,
  localRepoUnreachableMessage,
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

    // Scratch dir (marker without .git)
    writeFileSync(join(dir, SCRATCH_MARKER), '1');
    expect(isScratchDir(dir)).toBe(true);

    // Readonly export + project clone + bareish markers
    writeFileSync(join(dir, READONLY_EXPORT_MARKER), '1');
    mkdirSync(join(dir, 'repo'));
    writeFileSync(join(dir, 'HEAD'), 'ref: refs/heads/main\n');
    expect(isReadonlyExportDir(dir)).toBe(true);
    expect(isProjectCloneDir(dir)).toBe(true);
    expect(isBareish(dir)).toBe(true);

    // .git directory makes it a worktree and no longer a scratch dir
    mkdirSync(join(dir, '.git'));
    expect(isWorktreeDir(dir)).toBe(true);
    expect(isScratchDir(dir)).toBe(false);

    // .git file pointer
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

    const msg = localRepoUnreachableMessage(
      'runner-1',
      new LocalRepoUnreachableError('/tmp/repo', 'not_found'),
    );
    expect(msg).toContain('runner-1');
    expect(msg).toContain('/tmp/repo');
  });

  it('returns workspace activity mtime or 0 for missing directories', async () => {
    const dir = makeTempDir();
    expect(await lastWorkspaceActivity(dir)).toBeGreaterThan(0);
    expect(await lastWorkspaceActivity(join(dir, 'nope'))).toBe(0);
  });
});
