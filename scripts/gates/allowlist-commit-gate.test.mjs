import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

const SCRIPT_PATH = resolve(import.meta.dirname, 'allowlist-commit-gate.mjs');
const tempDirs = [];

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-allowlist-gate-'));
  tempDirs.push(dir);
  git(dir, ['init']);
  git(dir, ['config', 'user.name', 'Cairn Test']);
  git(dir, ['config', 'user.email', 'test@cairn.local']);
  git(dir, ['config', 'commit.gpgsign', 'false']);
  return dir;
}

function writeRepoFile(repoDir, relPath, content) {
  const fullPath = join(repoDir, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, 'utf8');
}

function runCli(args, extraEnv = {}) {
  const env = { ...process.env };
  delete env.PREPUSH_BASE_SHA;
  delete env.ALLOWLIST_EXCEPTION;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    encoding: 'utf8',
    env,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { force: true, recursive: true });
    }
  }
});

describe('allowlist-commit-gate', () => {
  it('passes when *-allowlist.json is updated in a standalone commit (optionally with docs)', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'scripts/foo-allowlist.json', '[]\n');
    writeRepoFile(repo, 'apps/server/src/a.ts', 'export const a = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: base']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    writeRepoFile(repo, 'scripts/foo-allowlist.json', '["entry"]\n');
    writeRepoFile(repo, 'docs/notes.md', '# notes\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: update foo allowlist']);

    const res = runCli(['--root', repo, '--base', baseSha]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /scanned 1 commit\(s\) across 1 tracked allowlist file\(s\)/);
  });

  it('fails with exit 1 when *-allowlist.json and source code change in the same commit without Allowlist-Exception', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'scripts/foo-allowlist.json', '[]\n');
    writeRepoFile(repo, 'apps/server/src/a.ts', 'export const a = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: base']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    writeRepoFile(repo, 'scripts/foo-allowlist.json', '["bypass"]\n');
    writeRepoFile(repo, 'apps/server/src/a.ts', 'export const a = 2;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'feat: sneak allowlist entry with code']);

    const res = runCli(['--root', repo, '--base', baseSha]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /modified in the same commit as source\/code files/);
  });

  it('passes when commit body documents Allowlist-Exception trailer', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'scripts/foo-allowlist.json', '[]\n');
    writeRepoFile(repo, 'apps/server/src/a.ts', 'export const a = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: base']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    writeRepoFile(repo, 'scripts/foo-allowlist.json', '["migrated"]\n');
    writeRepoFile(repo, 'apps/server/src/a.ts', 'export const a = 2;\n');
    git(repo, ['add', '.']);
    git(repo, [
      'commit',
      '-m',
      'refactor: rename path\n\nAllowlist-Exception: path rename in same atomic move',
    ]);

    const res = runCli(['--root', repo, '--base', baseSha]);
    assert.equal(res.status, 0, res.stderr);
  });

  it('fails scope self-check with exit 2 when tracked allowlists < minAllowlists', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'apps/server/src/a.ts', 'export const a = 1;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: base']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    const res = runCli(['--root', repo, '--base', baseSha, '--min-allowlists', '1']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /only found 0 tracked allowlist file\(s\) \(expected >= 1\)/);
  });
});
