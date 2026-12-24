import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

const SCRIPT_PATH = resolve(import.meta.dirname, 'file-lines-ratchet.mjs');
const REPO_BASELINE = resolve(import.meta.dirname, 'file-lines-baseline.json');
const tempDirs = [];

function tempRepo(files, baseline) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-file-lines-ratchet-'));
  tempDirs.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text, 'utf8');
  }
  mkdirSync(join(dir, 'scripts/gates'), { recursive: true });
  writeFileSync(
    join(dir, 'scripts/gates/file-lines-baseline.json'),
    JSON.stringify(baseline),
    'utf8',
  );
  return dir;
}

const lines = (n) => Array.from({ length: n }, (_, i) => `export const v${i} = ${i};\n`).join('');
const run = (args) => spawnSync(process.execPath, [SCRIPT_PATH, ...args], { encoding: 'utf8' });

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop(), { force: true, recursive: true });
});

describe('file-lines-ratchet', () => {
  it('fails with exit 1 when a hotspot grows by one line, and names the file and the growth', () => {
    const repo = tempRepo(
      { 'apps/server/src/big.ts': lines(11) },
      { 'apps/server/src/big.ts': 10 },
    );
    const res = run(['--root', repo]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /apps\/server\/src\/big\.ts: 11 lines > ceiling 10 \(\+1\)/);
  });

  it('fails with exit 1 when a brand-new unbaselined production file exceeds 600 lines', () => {
    const repo = tempRepo({ 'apps/server/src/mid.ts': lines(601) }, {});
    const res = run(['--root', repo]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /apps\/server\/src\/mid\.ts: 601 lines > ceiling 600 \(\+1\)/);
  });

  it('passes for a brand-new unbaselined production file at exactly 600 lines', () => {
    const repo = tempRepo({ 'apps/server/src/exact.ts': lines(600) }, {});
    const res = run(['--root', repo]);
    assert.equal(res.status, 0);
  });

  it('warns without failing for files between 601 and 800 lines when explicitly passed --max-lines 800', () => {
    const repo = tempRepo({ 'apps/server/src/mid.ts': lines(650) }, {});
    const res = run(['--root', repo, '--max-lines', '800']);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /WARN: 1 file\(s\) between 601-800 lines/);
    assert.match(res.stdout, /apps\/server\/src\/mid\.ts: 650 lines/);
  });

  it('passes at the ceiling and when the file shrinks, and --update-baseline lowers the ceiling', () => {
    const repo = tempRepo(
      { 'apps/server/src/big.ts': lines(805) },
      { 'apps/server/src/big.ts': 810 },
    );
    const shrunk = run(['--root', repo]);
    assert.equal(shrunk.status, 0);
    assert.match(shrunk.stdout, /shrank \(805\/810\)/);

    assert.equal(run(['--root', repo, '--update-baseline']).status, 0);
    const baseline = JSON.parse(
      readFileSync(join(repo, 'scripts/gates/file-lines-baseline.json'), 'utf8'),
    );
    assert.deepEqual(baseline, { 'apps/server/src/big.ts': 805 });
    writeFileSync(join(repo, 'apps/server/src/big.ts'), lines(806), 'utf8');
    assert.equal(run(['--root', repo]).status, 1);
  });

  it('counts a last line without a newline', () => {
    const repo = tempRepo({ 'a.ts': 'one\ntwo' }, { 'a.ts': 1 });
    const res = run(['--root', repo]);
    assert.equal(res.status, 1);
    assert.match(res.stderr, /a\.ts: 2 lines > ceiling 1/);
  });

  it('fails with exit 2 when the baseline names a file that is gone or is malformed', () => {
    assert.equal(run(['--root', tempRepo({}, { 'gone.ts': 3 })]).status, 2);
    assert.equal(run(['--root', tempRepo({ 'a.ts': 'x\n' }, { 'a.ts': 'many' })]).status, 2);
    assert.equal(run(['--root', tempRepo({}, {})]).status, 0);
  });

  it('the repository baseline is a valid object mapping paths to ceilings', () => {
    const baseline = JSON.parse(readFileSync(REPO_BASELINE, 'utf8'));
    assert.equal(typeof baseline, 'object');
    assert.notEqual(baseline, null);
  });
});
