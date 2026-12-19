import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

const SCRIPT_PATH = resolve(import.meta.dirname, 'perf-budget-ratchet.mjs');
const tempDirs = [];

function git(dir, ...args) {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();
}

function repoWith(before, after) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-perf-budget-ratchet-'));
  tempDirs.push(dir);
  mkdirSync(join(dir, 'apps/web/perf'), { recursive: true });
  git(dir, 'init', '-q');
  const write = (ceilings) =>
    writeFileSync(join(dir, 'apps/web/perf/budgets.json'), JSON.stringify({ ceilings }), 'utf8');
  write(before);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'base');
  const base = git(dir, 'rev-parse', 'HEAD');
  write(after);
  return { dir, base };
}

const run = (dir, base) =>
  spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir, '--base', base], { encoding: 'utf8' });

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { force: true, recursive: true });
});

describe('perf-budget-ratchet', () => {
  it('fails when a ceiling goes up, naming the key and that the owner must approve', () => {
    const { dir, base } = repoWith(
      { 'idleCpu.waiting.treePercent': 16, 'flicker.remountTotal': 1 },
      { 'idleCpu.waiting.treePercent': 22, 'flicker.remountTotal': 2 },
    );
    const res = run(dir, base);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /idleCpu\.waiting\.treePercent ceiling 16 -> 22/);
    assert.match(res.stderr, /flicker\.remountTotal ceiling 1 -> 2/);
    assert.match(res.stderr, /owner's approval/);
  });

  it('fails when a ceiling is removed', () => {
    const { dir, base } = repoWith(
      { 'flicker.blink': 0, 'cls.long-reply': 0.01 },
      { 'flicker.blink': 0 },
    );
    const res = run(dir, base);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /cls\.long-reply ceiling 0\.01 -> removed/);
  });

  it('accepts the declared waiting-CPU rename only when the new key carries a ceiling', () => {
    const renamed = repoWith(
      { 'idleCpu.waiting.treePercent': 22 },
      { 'idleCpu.waiting.drawnQuadsPerFrame': 24 },
    );
    assert.equal(run(renamed.dir, renamed.base).status, 0);
    const dropped = repoWith({ 'idleCpu.waiting.treePercent': 22 }, {});
    const res = run(dropped.dir, dropped.base);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /treePercent ceiling 22 -> removed/);
  });

  it('passes when ceilings are lowered, unchanged or newly added', () => {
    const { dir, base } = repoWith(
      { 'flicker.remountTotal': 2, 'cls.long-reply': 0.01 },
      { 'flicker.remountTotal': 1, 'cls.long-reply': 0.01, 'coldOpen.gapPx': 45 },
    );
    const res = run(dir, base);
    assert.equal(res.status, 0, res.stderr);
  });
});
