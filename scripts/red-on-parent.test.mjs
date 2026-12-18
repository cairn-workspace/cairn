import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, it } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, 'red-on-parent.mjs');
const FIXED = 'export const add = (a, b) => a + b;\n';
const BUGGY = 'export const add = (a, b) => a - b;\n';
const TEST_FILE =
  "import assert from 'node:assert/strict';\nimport { add } from '../src/add.mjs';\nassert.equal(add(2, 3), 5);\n";
const tempDirs = [];

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function write(repo, path, content) {
  const full = join(repo, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function commitAll(repo, message) {
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', message]);
}

function createFixture() {
  const repo = mkdtempSync(join(tmpdir(), 'red-on-parent-'));
  tempDirs.push(repo);
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Fixture']);
  git(repo, ['config', 'user.email', 'fixture@example.test']);
  git(repo, ['config', 'commit.gpgsign', 'false']);
  write(repo, 'src/add.mjs', BUGGY);
  commitAll(repo, 'buggy parent');
  const base = git(repo, ['rev-parse', 'HEAD']);
  git(repo, ['update-ref', 'refs/remotes/origin/main', base]);
  git(repo, ['checkout', '-b', 'fix']);
  write(repo, 'src/add.mjs', FIXED);
  write(repo, 'test/add.test.mjs', TEST_FILE);
  commitAll(repo, 'fix add with test');
  return { repo, base };
}

function runTool(repo, args) {
  return spawnSync('node', [SCRIPT, ...args], { cwd: repo, encoding: 'utf8' });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('red-on-parent', () => {
  it('reports RED when the test fails on the parent source and restores the fix', () => {
    const { repo } = createFixture();
    const result = runTool(repo, ['--', 'node', 'test/add.test.mjs']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /RED/);
    assert.equal(readFileSync(join(repo, 'src/add.mjs'), 'utf8'), FIXED);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  });

  it('reports GREEN and exits non-zero when the test passes on the parent source', () => {
    const { repo } = createFixture();
    write(repo, 'test/noop.test.mjs', 'process.exit(0);\n');
    commitAll(repo, 'noop test');
    const result = runTool(repo, ['--', 'node', 'test/noop.test.mjs']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /GREEN/);
    assert.equal(readFileSync(join(repo, 'src/add.mjs'), 'utf8'), FIXED);
  });

  it('sets aside uncommitted and untracked source but keeps test files', () => {
    const { repo, base } = createFixture();
    write(repo, 'src/extra.mjs', 'export const extra = 1;\n');
    write(repo, 'src/add.mjs', `${FIXED}// uncommitted\n`);
    const probe = [
      "import { existsSync, readFileSync } from 'node:fs';",
      "const sawParent = readFileSync('src/add.mjs', 'utf8').includes('a - b');",
      "const extraGone = !existsSync('src/extra.mjs');",
      "const testKept = existsSync('test/add.test.mjs');",
      'process.exit(sawParent && extraGone && testKept ? 7 : 0);',
    ].join('\n');
    const probePath = `${repo}-probe.mjs`;
    writeFileSync(probePath, probe);
    const before = git(repo, ['status', '--porcelain']);
    const result = runTool(repo, ['--base', base, '--', 'node', probePath]);
    rmSync(probePath);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /exit 7/);
    assert.equal(git(repo, ['status', '--porcelain']), before);
    assert.equal(readFileSync(join(repo, 'src/add.mjs'), 'utf8'), `${FIXED}// uncommitted\n`);
    assert.equal(existsSync(join(repo, 'src/extra.mjs')), true);
  });

  it('restores the fix when the command fails to start', () => {
    const { repo } = createFixture();
    const result = runTool(repo, ['--', 'definitely-not-a-command-xyz']);
    assert.equal(result.status, 2);
    assert.equal(readFileSync(join(repo, 'src/add.mjs'), 'utf8'), FIXED);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  });

  it('restores the fix when interrupted with SIGINT', async () => {
    const { repo } = createFixture();
    const marker = `${repo}-started`;
    const hold = `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x'); setInterval(() => {}, 1000)`;
    const child = spawn('node', [SCRIPT, '--', 'node', '-e', hold], { cwd: repo, stdio: 'ignore' });
    const exited = new Promise((resolveExit) => child.on('close', (code) => resolveExit(code)));
    const deadline = Date.now() + 15000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(existsSync(marker), true, 'command never started');
    assert.equal(readFileSync(join(repo, 'src/add.mjs'), 'utf8'), FIXED);
    assert.equal(git(repo, ['worktree', 'list']).split('\n').length, 2);
    child.kill('SIGINT');
    assert.equal(await exited, 130);
    rmSync(marker, { force: true });
    assert.equal(git(repo, ['worktree', 'list']).split('\n').length, 1);
    assert.equal(readFileSync(join(repo, 'src/add.mjs'), 'utf8'), FIXED);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  });

  it('leaves the caller tree on the fixed source while the command runs in a copy', async () => {
    const { repo } = createFixture();
    write(repo, 'src/add.mjs', `${FIXED}// uncommitted\n`);
    const marker = `${repo}-started`;
    const release = `${repo}-release`;
    const slow = [
      "const fs = require('node:fs');",
      "const sawParent = fs.readFileSync('src/add.mjs', 'utf8').includes('a - b');",
      `fs.writeFileSync(${JSON.stringify(marker)}, process.cwd() + String.fromCharCode(10) + sawParent);`,
      `const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(release)})) clearInterval(wait); }, 20);`,
    ].join('\n');
    const child = spawn('node', [SCRIPT, '--', 'node', '-e', slow], { cwd: repo, stdio: 'ignore' });
    const exited = new Promise((resolveExit) => child.on('close', (code) => resolveExit(code)));
    const deadline = Date.now() + 15000;
    while (!existsSync(marker) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(existsSync(marker), true, 'command never started');
    assert.equal(readFileSync(join(repo, 'src/add.mjs'), 'utf8'), `${FIXED}// uncommitted\n`);
    assert.equal(git(repo, ['status', '--porcelain']), 'M src/add.mjs');
    const [commandCwd, sawParent] = readFileSync(marker, 'utf8').split('\n');
    assert.notEqual(commandCwd, repo);
    assert.equal(sawParent, 'true');
    writeFileSync(release, '');
    assert.equal(await exited, 1);
    rmSync(marker, { force: true });
    rmSync(release, { force: true });
    assert.equal(existsSync(commandCwd), false);
  });

  it('refuses without touching anything when the tree has unresolved conflicts', () => {
    const { repo, base } = createFixture();
    git(repo, ['checkout', '-b', 'other', base]);
    write(repo, 'src/add.mjs', 'export const add = () => 0;\n');
    commitAll(repo, 'conflicting change');
    spawnSync('git', ['merge', 'fix'], { cwd: repo });
    const before = git(repo, ['status', '--porcelain']);
    const content = readFileSync(join(repo, 'src/add.mjs'), 'utf8');
    const result = runTool(repo, ['--base', base, '--', 'node', '-e', 'process.exit(1)']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /cannot reverse-apply/);
    assert.equal(git(repo, ['status', '--porcelain']), before);
    assert.equal(readFileSync(join(repo, 'src/add.mjs'), 'utf8'), content);
    assert.equal(git(repo, ['worktree', 'list']).split('\n').length, 1);
  });

  it('honours --tests to decide which paths stay in place', () => {
    const { repo } = createFixture();
    const result = runTool(repo, ['--tests', 'checks/**', '--', 'node', 'test/add.test.mjs']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stderr, /set aside 2 non-test file\(s\)/);
    assert.equal(git(repo, ['status', '--porcelain']), '');
  });

  it('refuses when there are no non-test changes', () => {
    const { repo } = createFixture();
    const result = runTool(repo, ['--base', 'HEAD', '--', 'node', '-e', '0']);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /nothing to set aside/);
  });
});
