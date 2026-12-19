import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { staleOpsMessage, staleOpsScripts } from './stale-ops-guard.mjs';

const git = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], {
    cwd,
    encoding: 'utf8',
  });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'stale-ops-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  git(root, 'init', '--bare', '-b', 'main', origin);
  git(root, 'clone', '-q', origin, work);
  mkdirSync(join(work, 'scripts/ops'), { recursive: true });
  writeFileSync(join(work, 'scripts/ops/check.mjs'), 'v1\n');
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'base');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
  const clone = join(root, 'clone');
  git(root, 'clone', '-q', origin, clone);
  return { root, origin, work, clone };
}

function advanceMain(work, path, body) {
  writeFileSync(join(work, path), body);
  git(work, 'add', '.');
  git(work, 'commit', '-qm', 'main moves');
  git(work, 'push', '-q', 'origin', 'HEAD:main');
}

test('a checkout behind origin/main on scripts/ops is stale and names the files', () => {
  const f = fixture();
  try {
    advanceMain(f.work, 'scripts/ops/check.mjs', 'v2\n');
    const result = staleOpsScripts({ cwd: f.clone });
    assert.equal(result.stale, true);
    assert.deepEqual(result.files, ['scripts/ops/check.mjs']);
    assert.match(staleOpsMessage('agent-passage', result), /up-to-date worktree/);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('main moving outside scripts/ops, or the branch editing its own ops scripts, is fresh', () => {
  const f = fixture();
  try {
    advanceMain(f.work, 'README.md', 'other\n');
    writeFileSync(join(f.clone, 'scripts/ops/check.mjs'), 'mine\n');
    git(f.clone, 'commit', '-qam', 'own ops edit');
    assert.equal(staleOpsScripts({ cwd: f.clone }).stale, false);
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});

test('preflight and push-queue never refuse on stale ops scripts; agent-passage still does', () => {
  const f = fixture();
  try {
    const repoRoot = new URL('../../..', import.meta.url).pathname;
    for (const dir of ['scripts', '.agents']) {
      cpSync(join(repoRoot, dir), join(f.clone, dir), { recursive: true });
    }
    symlinkSync(join(repoRoot, 'node_modules'), join(f.clone, 'node_modules'));
    git(f.clone, 'add', '.');
    git(f.clone, 'commit', '-qm', 'vendor current ops scripts');
    git(f.clone, 'push', '-q', 'origin', 'HEAD:main');
    git(f.work, 'pull', '-q', 'origin', 'main');
    advanceMain(f.work, 'scripts/ops/check.mjs', 'v2\n');
    for (const [script, args, refuses] of [
      ['agent-passage.mjs', ['health'], true],
      ['preflight.mjs', ['--stamp-only'], false],
      ['push-queue.mjs', ['--stamp-only'], false],
    ]) {
      const run = spawnSync(process.execPath, [join(f.clone, 'scripts/ops', script), ...args], {
        cwd: f.clone,
        encoding: 'utf8',
      });
      const refused = /refused: .*scripts\/ops is behind origin\/main/.test(run.stderr);
      assert.equal(refused, refuses, `${script}: ${run.stderr}`);
    }
  } finally {
    rmSync(f.root, { recursive: true, force: true });
  }
});
