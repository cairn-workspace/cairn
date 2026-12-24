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
    assert.doesNotMatch(text, /cairn-(server|daemon|self-deploy|trace-store)/);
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

  const env = {
    ...process.env,
    CAIRN_LOCAL_REPO: source,
    CAIRN_FALLBACK_REPO: join(root, 'no-fallback'),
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

  const second = commitFile('two.txt', 'second');
  assert.equal(git(source, ['rev-parse', 'main']), second);
  writeFileSync(deployedShaFile, `${second}\n`);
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

test('eval-checkout.sh resolves DEPLOYED_SHA locally from stale-main origin/main and detached deploy-build HEAD', (t) => {
  const root = makeTestTempDir('eval-checkout-remote-ref-');
  t.after(() => releaseTestTempDir(root));
  const upstream = join(root, 'upstream');
  const source = join(root, 'source');
  const deployBuild = join(root, 'deploy-build');
  const checkout = join(root, 'eval', 'repo');
  const deployedShaFile = join(root, 'DEPLOYED_SHA');
  mkdirSync(upstream, { recursive: true });
  execFileSync('git', ['init', '--quiet', '-b', 'main', upstream]);

  const commitUpstream = (name, message) => {
    writeFileSync(join(upstream, name), `${message}\n`);
    git(upstream, ['add', name]);
    git(upstream, ['commit', '--quiet', '-m', message]);
    return git(upstream, ['rev-parse', 'HEAD']);
  };
  const first = commitUpstream('one.txt', 'first');
  execFileSync('git', ['clone', '--quiet', upstream, source]);
  execFileSync('git', ['clone', '--quiet', upstream, deployBuild]);

  const env = {
    ...process.env,
    CAIRN_LOCAL_REPO: source,
    CAIRN_FALLBACK_REPO: deployBuild,
    CAIRN_EVAL_CHECKOUT: checkout,
    CAIRN_DEPLOYED_SHA_FILE: deployedShaFile,
  };
  const run = () => spawnSync(checkoutScript, [], { env, encoding: 'utf8' });
  const head = () => git(checkout, ['rev-parse', 'HEAD']);

  writeFileSync(deployedShaFile, `${first}\n`);
  const initial = run();
  assert.equal(initial.status, 0, initial.stderr);
  assert.equal(head(), first);

  const second = commitUpstream('two.txt', 'second');
  git(source, ['fetch', '--quiet', 'origin', 'main']);
  git(source, ['remote', 'set-url', 'origin', '/nonexistent/upstream']);
  assert.equal(git(source, ['rev-parse', 'refs/heads/main']), first);
  assert.equal(git(source, ['rev-parse', 'refs/remotes/origin/main']), second);

  writeFileSync(deployedShaFile, `${second}\n`);
  const fromRemoteRef = run();
  assert.equal(fromRemoteRef.status, 0, fromRemoteRef.stderr);
  assert.equal(head(), second);
  assert.equal(git(checkout, ['remote', 'get-url', 'origin']), source);

  const third = commitUpstream('three.txt', 'third');
  git(deployBuild, ['fetch', '--quiet', 'origin', 'main']);
  git(deployBuild, ['checkout', '--quiet', '--detach', third]);
  assert.equal(git(deployBuild, ['rev-parse', 'refs/heads/main']), first);
  assert.equal(git(deployBuild, ['rev-parse', 'HEAD']), third);

  writeFileSync(deployedShaFile, `${third}\n`);
  const fromDeployBuild = run();
  assert.equal(fromDeployBuild.status, 0, fromDeployBuild.stderr);
  assert.equal(head(), third);
  assert.equal(git(checkout, ['remote', 'get-url', 'origin']), source);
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
  const deployedShaFile = join(root, 'DEPLOYED_SHA');
  mkdirSync(home, { recursive: true });
  mkdirSync(source, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(log, '');
  execFileSync('git', ['init', '--quiet', '-b', 'main', source]);
  writeFileSync(join(source, 'package.json'), '{"type":"module"}\n');
  git(source, ['add', 'package.json']);
  git(source, ['commit', '--quiet', '-m', 'fixture']);
  const sha = git(source, ['rev-parse', 'HEAD']);
  writeFileSync(deployedShaFile, `${sha}\n`);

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
    CAIRN_DEPLOYED_SHA_FILE: deployedShaFile,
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
