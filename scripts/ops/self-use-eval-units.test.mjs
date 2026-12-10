import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../test-tmpdir.mjs';

const dir = join(import.meta.dirname, 'systemd');
const checkoutScript = join(import.meta.dirname, 'eval-checkout.sh');
const installerPath = join(import.meta.dirname, 'install-self-use-eval.sh');
const unit = (name) => readFileSync(join(dir, name), 'utf8');
const execStartPreLines = (name) =>
  unit(name)
    .split('\n')
    .filter((line) => line.startsWith('ExecStartPre='));

const git = (cwd, args) =>
  execFileSync(
    'git',
    ['-c', 'user.email=lane@example.invalid', '-c', 'user.name=lane', '-C', cwd, ...args],
    { encoding: 'utf8' },
  ).trim();

test('the daily scorecard unit is free: it loads no provider key and runs no model', () => {
  const service = unit('cairn-self-use-scorecard.service');
  assert.doesNotMatch(service, /EnvironmentFile|self-use-acceptance|eval:self-use|run\.ts/);
  assert.match(service, /self-use-scorecard\.mjs/);
  assert.match(unit('cairn-self-use-scorecard.timer'), /OnCalendar=\*-\*-\* /);
});

test('the weekly unit runs the one-repetition weekly mode with a 6 USD week limit', () => {
  const service = unit('cairn-self-use-weekly.service');
  assert.match(service, /eval:self-use-weekly\s*$/m);
  assert.doesNotMatch(service, /signoff|flake-check/);
  assert.match(service, /^Environment=SELF_USE_WEEKLY_BUDGET_USD=6$/m);
  assert.match(service, /^EnvironmentFile=%h\/\.config\/cairn\/self-use-acceptance\.env$/m);
  assert.match(unit('cairn-self-use-weekly.timer'), /^OnCalendar=Sun /m);
});

test('both units run from the stable eval checkout and never touch the product units', () => {
  for (const name of ['cairn-self-use-scorecard.service', 'cairn-self-use-weekly.service']) {
    const text = unit(name);
    assert.match(text, /%h\/cairn-eval\/repo/);
    assert.doesNotMatch(text, /\.claude\/worktrees/);
    assert.doesNotMatch(text, /cairn-(server|daemon|self-deploy|trace-store)/);
  }
});

test('both units prepare only through eval-checkout.sh at the deployed sha', () => {
  const expected = {
    'cairn-self-use-scorecard.service': 'ExecStartPre=%h/cairn-eval/eval-checkout.sh',
    'cairn-self-use-weekly.service': 'ExecStartPre=%h/cairn-eval/eval-checkout.sh --install',
  };
  for (const [name, line] of Object.entries(expected)) {
    const text = unit(name);
    const lines = execStartPreLines(name);
    assert.deepEqual(lines, [line]);
    // a missing checkout must not stop systemd before ExecStartPre can create it
    assert.match(text, /^WorkingDirectory=-%h\/cairn-eval\/repo$/m);
    assert.equal(lines[0].startsWith('ExecStartPre=-'), false);
    assert.match(lines[0], /^ExecStartPre=%h\/cairn-eval\/eval-checkout\.sh( --install)?$/);
    assert.doesNotMatch(lines[0], /git/);
    assert.doesNotMatch(lines[0], /pnpm\s.*install/);
    assert.doesNotMatch(text, /origin\/main/);
  }
  assert.equal(execStartPreLines('cairn-self-use-weekly.service')[0].endsWith(' --install'), true);
  assert.equal(
    execStartPreLines('cairn-self-use-scorecard.service')[0].includes('--install'),
    false,
  );
});

test('eval-checkout.sh clones locally, follows DEPLOYED_SHA, and fails without moving', (t) => {
  const root = makeTestTempDir('eval-checkout-');
  t.after(() => releaseTestTempDir(root));
  const source = join(root, 'source');
  const checkout = join(root, 'eval', 'repo');
  const deployedShaFile = join(root, 'DEPLOYED_SHA');
  mkdirSync(source, { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main', source]);

  const commitFile = (name, message) => {
    writeFileSync(join(source, name), `${message}\n`);
    git(source, ['add', name]);
    git(source, ['commit', '--quiet', '-m', message]);
    return git(source, ['rev-parse', 'HEAD']);
  };
  const first = commitFile('one.txt', 'first');
  git(source, ['checkout', '--quiet', '-b', 'integration/local']);

  const env = {
    ...process.env,
    CAIRN_LOCAL_REPO: source,
    CAIRN_EVAL_CHECKOUT: checkout,
    CAIRN_DEPLOYED_SHA_FILE: deployedShaFile,
  };
  const run = (args = []) => spawnSync(checkoutScript, args, { env, encoding: 'utf8' });
  const head = () => git(checkout, ['rev-parse', 'HEAD']);

  writeFileSync(deployedShaFile, `${first}\n`);
  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(initial.stdout.trim(), `eval checkout at ${first}`);
  assert.equal(existsSync(join(checkout, '.git')), true);
  assert.equal(git(checkout, ['remote', 'get-url', 'origin']), source);
  assert.equal(head(), first);

  // the live deploy sits on integration/local, ahead of a stale local main
  const second = commitFile('two.txt', 'second');
  assert.equal(git(source, ['rev-parse', 'main']), first);
  writeFileSync(deployedShaFile, `${second}\n`);
  // a stale origin (the old installer cloned GitHub) and a tampered tracked file must not stick
  git(checkout, ['remote', 'set-url', 'origin', '/nonexistent/old-origin']);
  writeFileSync(join(checkout, 'one.txt'), 'TAMPERED\n');
  const moved = run();
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(moved.stdout.trim(), `eval checkout at ${second}`);
  assert.equal(head(), second);
  assert.equal(git(checkout, ['remote', 'get-url', 'origin']), source);
  assert.equal(git(checkout, ['status', '--porcelain', '--untracked-files=no']), '');

  const bin = join(root, 'bin');
  const pnpmLog = join(root, 'pnpm-args');
  mkdirSync(bin);
  const fakePnpm = join(bin, 'pnpm');
  writeFileSync(fakePnpm, '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@" >> "$PNPM_LOG"\n');
  chmodSync(fakePnpm, 0o755);
  const installEnv = {
    ...env,
    PATH: `${bin}:${process.env.PATH}`,
    PNPM_LOG: pnpmLog,
  };
  const installed = spawnSync(checkoutScript, ['--install'], {
    env: installEnv,
    encoding: 'utf8',
  });
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(
    readFileSync(pnpmLog, 'utf8'),
    `--dir\n${checkout}\ninstall\n--frozen-lockfile\n--ignore-scripts\n--reporter=silent\n`,
  );
  assert.equal(head(), second);

  const absentSha = '0'.repeat(40);
  writeFileSync(deployedShaFile, `${absentSha}\n`);
  const absent = run();
  assert.notEqual(absent.status, 0);
  assert.match(absent.stderr, new RegExp(absentSha));
  assert.equal(head(), second);

  writeFileSync(deployedShaFile, 'not a sha\n');
  const garbage = run();
  assert.notEqual(garbage.status, 0);
  assert.match(garbage.stderr, /invalid deployed sha/);
  assert.equal(head(), second);

  rmSync(deployedShaFile);
  const missing = run();
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /deployed sha file not found/);
  assert.equal(head(), second);
});

test('eval-checkout.sh is executable and installer uses it without origin/main', () => {
  assert.equal((statSync(checkoutScript).mode & 0o111) !== 0, true);
  const installer = readFileSync(installerPath, 'utf8');
  assert.doesNotMatch(installer, /origin\/main/);
  assert.doesNotMatch(installer, /remote get-url/);
  assert.match(installer, /eval-checkout\.sh/);
});
