import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { gitWorktreePrim } from '../src/workspace/git/worktree.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function createOriginRepo(root: string): string {
  const originDir = join(root, 'origin-src');
  mkdirSync(originDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: originDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], {
    cwd: originDir,
    stdio: 'ignore',
  });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: originDir, stdio: 'ignore' });
  writeFileSync(join(originDir, 'README.md'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'README.md'], { cwd: originDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: originDir, stdio: 'ignore' });
  return originDir;
}

describe('gitWorktreePrim.clone when process cwd is deleted', () => {
  test('clones bare and non-bare repositories even after the current working directory is removed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-clone-missing-cwd-'));
    tempDirs.push(root);
    const originDir = createOriginRepo(root);
    const ephemeralCwd = join(root, 'deleted-bundle-cwd');
    mkdirSync(ephemeralCwd, { recursive: true });

    const originalCwd = process.cwd();
    const bareTarget = join(root, 'nested', 'cache', 'repo.git');
    const regularTarget = join(root, 'nested', 'checkout', 'repo');

    process.chdir(ephemeralCwd);
    rmSync(ephemeralCwd, { recursive: true, force: true });
    try {
      await gitWorktreePrim.clone(originDir, bareTarget, null, { bare: true, partial: false });
      await gitWorktreePrim.clone(originDir, regularTarget, null, { bare: false });
    } finally {
      process.chdir(originalCwd);
    }

    expect(existsSync(join(bareTarget, 'HEAD'))).toBe(true);
    expect(existsSync(join(regularTarget, 'README.md'))).toBe(true);
  });
});
