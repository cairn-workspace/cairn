import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';

const PREFLIGHT = resolve(import.meta.dirname, 'preflight.mjs');
const STATE_MODULE = resolve(import.meta.dirname, 'preflight-run-state.mjs');
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'xiechimon',
  GIT_AUTHOR_EMAIL: '157263579+xiechimon@users.noreply.github.com',
  GIT_COMMITTER_NAME: 'xiechimon',
  GIT_COMMITTER_EMAIL: '157263579+xiechimon@users.noreply.github.com',
};

const git = (cwd, args) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV } }).trim();

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const until = async (condition) => {
  for (let i = 0; i < 100; i += 1) {
    if (condition()) return;
    await new Promise((done) => setTimeout(done, 50));
  }
  assert.fail('condition never became true');
};

const control = (cwd, flag) =>
  spawnSync(process.execPath, [PREFLIGHT, flag], { cwd, encoding: 'utf8' });

function startFakeRun(cwd, root, exitAfterMs) {
  const driver = join(root, `driver-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    driver,
    `import { spawn, execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { recordRunStart } from ${JSON.stringify(STATE_MODULE)};
const gitDir = resolve(execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-dir'], { encoding: 'utf8' }).trim());
recordRunStart(gitDir);
const child = spawn('sleep', ['60'], { stdio: 'ignore' });
console.log(child.pid);
${exitAfterMs ? `setTimeout(() => { child.kill(); process.exit(0); }, ${exitAfterMs});` : 'setInterval(() => {}, 1000);'}
`,
  );
  const run = spawn(process.execPath, [driver], { cwd, stdio: ['ignore', 'pipe', 'ignore'] });
  const childPid = new Promise((done, fail) => {
    run.stdout.once('data', (d) => done(Number(d)));
    run.once('exit', () => fail(new Error('fake run exited before reporting its child')));
  });
  return { run, childPid };
}

test('--cancel stops only this worktree run and its process tree; --status reports running then finished', async () => {
  const root = makeTestTempDir('preflight-control');
  const runs = [];
  try {
    const main = join(root, 'main');
    git(root, ['init', '-q', main]);
    git(main, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const laneA = join(root, 'lane-a');
    const laneB = join(root, 'lane-b');
    git(main, ['worktree', 'add', '-q', '-b', 'a', laneA]);
    git(main, ['worktree', 'add', '-q', '-b', 'b', laneB]);

    assert.match(control(laneA, '--status').stdout, /\bnone\b/);

    const a = startFakeRun(laneA, root);
    const b = startFakeRun(laneB, root);
    runs.push(a.run, b.run);
    const aChild = await a.childPid;
    const bChild = await b.childPid;

    assert.match(control(laneA, '--status').stdout, /\brunning\b/);
    assert.match(control(laneB, '--status').stdout, /\brunning\b/);

    assert.match(control(laneA, '--cancel').stdout, /cancelled/);
    await until(() => !alive(a.run.pid) && !alive(aChild));

    assert.ok(alive(b.run.pid), 'run from the other worktree must survive');
    assert.ok(alive(bChild), 'child of the other worktree must survive');
    assert.match(control(laneA, '--status').stdout, /\bred\b.*cancelled|cancelled.*\bred\b/);
    assert.match(control(laneB, '--status').stdout, /\brunning\b/);
  } finally {
    for (const run of runs) if (run.pid && alive(run.pid)) process.kill(run.pid, 'SIGKILL');
    releaseTestTempDir(root);
  }
});

test('--status goes from running to green when the run exits cleanly', async () => {
  const root = makeTestTempDir('preflight-control');
  try {
    const main = join(root, 'main');
    git(root, ['init', '-q', main]);
    git(main, ['commit', '-q', '--allow-empty', '-m', 'init']);
    const { run, childPid } = startFakeRun(main, root, 600);
    childPid.catch(() => {});
    await new Promise((done, fail) => {
      run.stdout.once('data', done);
      run.once('exit', () => fail(new Error('fake run exited early')));
    });
    assert.match(control(main, '--status').stdout, /\brunning\b/);
    await new Promise((done) => run.once('exit', done));
    assert.match(control(main, '--status').stdout, /\bgreen\b/);
  } finally {
    releaseTestTempDir(root);
  }
});
