import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../../testing/test-tmpdir.mjs';
import { managedMarker } from '../deploy/host-units.mjs';

const dir = join(import.meta.dirname, '..', '..', '..', 'infra', 'systemd');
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
  assert.match(service, /self-use-scorecard\.mjs --sync-issues/);
  assert.match(unit('cairn-self-use-scorecard.timer'), /OnCalendar=\*-\*-\* /);
});

test('retained eval units run from the stable eval checkout and never touch the product units', () => {
  for (const name of [
    'cairn-self-use-scorecard.service',
    'cairn-unknown-bugs-nightly.service',
    'cairn-agent-soak.service',
  ]) {
    const text = unit(name);
    assert.match(text, /%h\/cairn-eval\/repo/);
    assert.doesNotMatch(text, /\.claude\/worktrees/);
    assert.doesNotMatch(text, /cairn-(server|daemon|trace-store)/);
  }
});

test('scorecard and unknown-bugs-nightly units prepare through eval-checkout.sh at the deployed sha', () => {
  for (const name of ['cairn-self-use-scorecard.service', 'cairn-unknown-bugs-nightly.service']) {
    const text = unit(name);
    assert.deepEqual(execStartPreLines(name), ['ExecStartPre=%h/cairn-eval/eval-checkout.sh']);
    assert.match(text, /^WorkingDirectory=-%h\/cairn-eval\/repo$/m);
    assert.doesNotMatch(text, /origin\/main/);
  }
});

test('eval-checkout.sh follows main of the upstream repository, and stays put when it cannot be read', (t) => {
  const root = makeTestTempDir('eval-checkout-');
  t.after(() => releaseTestTempDir(root));
  const upstream = join(root, 'upstream');
  const source = join(root, 'source');
  const checkout = join(root, 'eval', 'repo');
  mkdirSync(upstream, { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main', upstream]);
  const commit = (name) => {
    writeFileSync(join(upstream, name), `${name}\n`);
    git(upstream, ['add', name]);
    git(upstream, ['commit', '--quiet', '-m', name]);
    return git(upstream, ['rev-parse', 'HEAD']);
  };
  const first = commit('one.txt');
  execFileSync('git', ['clone', '--quiet', upstream, source]);

  const bin = join(root, 'bin');
  const pnpmLog = join(root, 'pnpm-args');
  mkdirSync(bin);
  writeFileSync(join(bin, 'pnpm'), '#!/usr/bin/env bash\nprintf \'%s\\n\' "$@" >> "$PNPM_LOG"\n', {
    mode: 0o755,
  });
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    PNPM_LOG: pnpmLog,
    CAIRN_LOCAL_REPO: source,
    CAIRN_EVAL_CHECKOUT: checkout,
  };
  const run = (args = []) => spawnSync(checkoutScript, args, { env, encoding: 'utf8' });
  const head = () => git(checkout, ['rev-parse', 'HEAD']);

  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(initial.stdout.trim(), `eval checkout at ${first}`);

  const second = commit('two.txt');
  writeFileSync(join(checkout, 'one.txt'), 'TAMPERED\n');
  const moved = run(['--install']);
  assert.equal(moved.status, 0, moved.stderr);
  assert.equal(head(), second);
  assert.equal(git(checkout, ['status', '--porcelain', '--untracked-files=no']), '');
  assert.equal(
    readFileSync(pnpmLog, 'utf8'),
    `--dir\n${checkout}\ninstall\n--frozen-lockfile\n--ignore-scripts\n--reporter=silent\n`,
  );

  git(source, ['remote', 'set-url', 'origin', join(root, 'gone')]);
  assert.notEqual(run().status, 0);
  assert.equal(head(), second);
});

test('eval-checkout.sh is executable and installer sets up only retained eval units without origin/main', () => {
  assert.equal((statSync(checkoutScript).mode & 0o111) !== 0, true);
  const installer = readFileSync(installerPath, 'utf8');
  assert.doesNotMatch(installer, /origin\/main/);
  assert.doesNotMatch(installer, /remote get-url/);
  assert.doesNotMatch(
    installer,
    /self-use-weekly|code-exam-harvest|self-use-acceptance|srt-settings/,
  );
  assert.match(installer, /eval-checkout\.sh/);
});

function installerFixture(t) {
  const root = makeTestTempDir('install-self-use-eval-');
  t.after(() => releaseTestTempDir(root));
  const home = join(root, 'home');
  const source = join(root, 'source');
  const bin = join(root, 'bin');
  const log = join(root, 'installer-calls.log');
  mkdirSync(home, { recursive: true });
  mkdirSync(source, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, '');
  execFileSync('git', ['init', '--quiet', '-b', 'main', source]);
  writeFileSync(join(source, 'package.json'), '{"type":"module"}\n');
  git(source, ['add', 'package.json']);
  git(source, ['commit', '--quiet', '-m', 'fixture']);
  const sha = git(source, ['rev-parse', 'HEAD']);
  git(source, ['remote', 'add', 'origin', source]);

  const executable = (name, text) => {
    const path = join(bin, name);
    writeFileSync(path, text);
    chmodSync(path, 0o755);
  };
  executable('systemctl', '#!/bin/sh\nprintf \'systemctl %s\\n\' "$*" >> "$INSTALL_LOG"\n');
  executable(
    'pnpm',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell syntax, not a JS template
    '#!/bin/sh\nprintf \'pnpm %s\\n\' "$*" >> "$INSTALL_LOG"\nexit "${FAKE_PNPM_STATUS:-0}"\n',
  );

  const env = {
    ...process.env,
    HOME: home,
    PATH: `${bin}:${process.env.PATH}`,
    INSTALL_LOG: log,
    CAIRN_LOCAL_REPO: source,
  };
  return { root, home, source, bin, log, sha, env };
}

function runInstaller(fixture) {
  return spawnSync(installerPath, [], {
    env: fixture.env,
    encoding: 'utf8',
  });
}

function assertInstallerFiles(fixture) {
  for (const name of [
    'cairn-self-use-scorecard.service',
    'cairn-self-use-scorecard.timer',
    'cairn-unknown-bugs-nightly.service',
    'cairn-unknown-bugs-nightly.timer',
    'cairn-agent-soak.service',
    'cairn-agent-soak.timer',
  ]) {
    assert.equal(
      readFileSync(join(fixture.home, '.config', 'systemd', 'user', name), 'utf8'),
      `${managedMarker('eval')}\n${unit(name)}`,
      `${name} must be installed with the eval managed marker`,
    );
  }
}

test('installer installs retained eval units and checkout without requiring weekly eval secrets', (t) => {
  const fixture = installerFixture(t);
  const result = runInstaller(fixture);
  assert.equal(result.status, 0, result.stderr);
  assertInstallerFiles(fixture);
  assert.equal(git(join(fixture.home, 'cairn-eval', 'repo'), ['rev-parse', 'HEAD']), fixture.sha);
  const calls = readFileSync(fixture.log, 'utf8');
  assert.match(calls, /systemctl --user daemon-reload/);
  assert.match(calls, /systemctl --user enable --now/);
  assert.match(calls, /pnpm --dir/);
});

test('installer still leaves updated units behind when dependency installation fails', (t) => {
  const fixture = installerFixture(t);
  const result = runInstaller({ ...fixture, env: { ...fixture.env, FAKE_PNPM_STATUS: '1' } });
  assert.notEqual(result.status, 0);
  assertInstallerFiles(fixture);
  assert.match(readFileSync(fixture.log, 'utf8'), /systemctl --user daemon-reload/);
});
