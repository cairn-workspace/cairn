import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

const SCRIPT_PATH = resolve(import.meta.dirname, 'lessons-freeze-gate.mjs');
const tempDirs = [];

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function createTempRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-lessons-freeze-'));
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

function runCli(args) {
  const env = { ...process.env };
  delete env.PREPUSH_BASE_SHA;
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

describe('lessons-freeze-gate', () => {
  it('passes on a clean repository without new docs/lessons files', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'README.md', '# Cairn\n');
    writeRepoFile(repo, 'apps/server/src/index.ts', 'export const ok = true;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init']);

    const res = runCli(['--root', repo, '--min-files', '2']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /scanned 2 tracked repo files \(min 2\); docs\/lessons additions=0/);
  });

  it('fails with exit 1 when an untracked, staged, or committed file is added under docs/lessons/', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'README.md', '# Cairn\n');
    writeRepoFile(repo, 'apps/server/src/index.ts', 'export const ok = true;\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init']);
    const baseSha = git(repo, ['rev-parse', 'HEAD']);

    writeRepoFile(repo, 'docs/lessons/2026-12-12-gotcha.md', '# Gotcha\n');
    const untrackedRes = runCli(['--root', repo, '--min-files', '2']);
    assert.equal(untrackedRes.status, 1);
    assert.match(untrackedRes.stderr, /docs\/lessons\/2026-12-12-gotcha\.md/);

    git(repo, ['add', 'docs/lessons/2026-12-12-gotcha.md']);
    git(repo, ['commit', '-m', 'docs: add prohibited lesson']);
    const committedRes = runCli(['--root', repo, '--min-files', '2', '--base', baseSha]);
    assert.equal(committedRes.status, 1);
    assert.match(committedRes.stderr, /docs\/lessons\/ is frozen/);
  });

  it('rejects tracked files under retired docs/lessons/ including former legacy filenames', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'README.md', '# Cairn\n');
    writeRepoFile(repo, 'docs/lessons/README.md', '# Legacy\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init with retired lesson']);

    const res = runCli(['--root', repo, '--min-files', '2']);
    assert.equal(res.status, 1, res.stdout);
    assert.match(res.stderr, /docs\/lessons\/README\.md/);
  });

  it('fails scope self-check with exit 2 when tracked repo files < minFiles', () => {
    const repo = createTempRepo();
    writeRepoFile(repo, 'README.md', '# Cairn\n');
    git(repo, ['add', '.']);
    git(repo, ['commit', '-m', 'chore: init']);

    const res = runCli(['--root', repo, '--min-files', '10']);
    assert.equal(res.status, 2);
    assert.match(res.stderr, /only scanned 1 tracked repo files \(expected >= 10\)/);
  });
});
