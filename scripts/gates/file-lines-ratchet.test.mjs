import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { countLines } from './file-lines-ratchet.mjs';

const SCRIPT_PATH = resolve(import.meta.dirname, 'file-lines-ratchet.mjs');
const REPO_ROOT = resolve(import.meta.dirname, '../..');
const tempDirs = [];

function tempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-file-lines-ratchet-'));
  tempDirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text, 'utf8');
  }
  return dir;
}

const lines = (n) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};\n`).join('');
const run = (args) => spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' });

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { force: true, recursive: true });
});

describe('file-lines-ratchet', () => {
  it('warns without failing when a file exceeds 1200 lines in default advisory mode (no baseline required)', () => {
    const repo = tempRepo({ 'apps/server/src/big.ts': lines(1205) });
    const res = run(['--root', repo]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /WARN: 1 file\(s\) exceed 1200 lines/);
    assert.match(res.stdout, /apps\/server\/src\/big\.ts: 1205 lines > 1200/);
  });

  it('fails with exit 1 when a file exceeds maxLines under explicit --strict', () => {
    const repo = tempRepo({ 'apps/server/src/big.ts': lines(1205) });
    const res = run(['--root', repo, '--strict']);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /apps\/server\/src\/big\.ts: 1205 lines > ceiling 1200 \(\+5\)/);
  });

  it('passes cleanly for files at or below 1200 lines', () => {
    const repo = tempRepo({ 'apps/server/src/exact.ts': lines(1200) });
    const res = run(['--root', repo, '--strict']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /over=0/);
  });

  it('countLines handles empty text, trailing newline, and missing trailing newline', () => {
    assert.equal(countLines(''), 0);
    assert.equal(countLines('one\ntwo\n'), 2);
    assert.equal(countLines('one\ntwo'), 2);
  });

  it('runs cleanly against the real repository with no baseline file', () => {
    const res = run(['--root', REPO_ROOT]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /advisory threshold 1200/);
  });
});
