import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

const SCRIPT_PATH = resolve(import.meta.dirname, 'large-blob-gate.mjs');
const tempDirs = [];

function tempGitRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-large-blob-gate-'));
  tempDirs.push(dir);
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  for (const [rel, buf] of Object.entries(files)) {
    writeFileSync(join(dir, rel), buf);
  }
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

const run = (dir) =>
  spawnSync(process.execPath, [SCRIPT_PATH, '--root', dir], { encoding: 'utf8' });

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { force: true, recursive: true });
});

describe('large-blob-gate', () => {
  it('fails with exit 1 when an unallowlisted tracked file exceeds 500 KB', () => {
    const repo = tempGitRepo({ 'proof.png': Buffer.alloc(550 * 1024, 1) });
    const res = run(repo);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /proof\.png: 563200 bytes/);
  });

  it('passes when tracked files stay under 500 KB', () => {
    const repo = tempGitRepo({ 'small.txt': Buffer.alloc(1024, 65) });
    const res = run(repo);
    assert.equal(res.status, 0);
  });
});
