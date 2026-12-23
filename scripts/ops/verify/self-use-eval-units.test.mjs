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

const dir = join(import.meta.dirname, '..', '..', '..', 'infra', 'systemd');
const checkoutScript = join(import.meta.dirname, 'eval-checkout.sh');
const installerPath = join(import.meta.dirname, 'install-self-use-eval.sh');
const srtSettingsPath = join(import.meta.dirname, 'self-use-srt-settings.json');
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

test('the weekly unit runs the one-repetition weekly mode with a 6 USD week limit and isolation', () => {
  const service = unit('cairn-self-use-weekly.service');
  assert.match(service, /eval:self-use-weekly/);
  assert.doesNotMatch(service, /signoff|flake-check/);
  assert.match(service, /^Environment=SELF_USE_WEEKLY_BUDGET_USD=6$/m);
  assert.match(service, /^Environment=SELF_USE_REQUIRE_SANDBOX=1$/m);
  assert.match(service, /^Environment=NODE_USE_ENV_PROXY=1$/m);
  assert.match(service, /^EnvironmentFile=%h\/\.config\/cairn\/self-use-acceptance\.env$/m);
  assert.match(unit('cairn-self-use-weekly.timer'), /^OnCalendar=Sun /m);
});

test('the weekly unit applies whitelist systemd hardening and wraps ExecStart in srt', () => {
  const service = unit('cairn-self-use-weekly.service');
  assert.match(service, /^ProtectHome=tmpfs$/m);
  assert.match(service, /^PrivateTmp=yes$/m);
  assert.match(service, /^NoNewPrivileges=yes$/m);
  assert.match(service, /^MemoryMax=5G$/m);
  assert.match(service, /^MemorySwapMax=0$/m);
  assert.match(service, /^BindReadOnlyPaths=.*%h\/cairn-eval\/repo/m);
  assert.match(
    service,
    /^BindReadOnlyPaths=.*%h\/\.cairn\/tools:%h\/cairn-eval\/work\/home\/\.cairn\/tools/m,
  );
  assert.match(service, /^BindReadOnlyPaths=.*-%h\/\.ssh:%h\/cairn-eval\/work\/home\/\.ssh/m);
  assert.match(
    service,
    /^BindReadOnlyPaths=.*-%h\/\.cache\/node\/corepack:%h\/cairn-eval\/work\/home\/\.cache\/node\/corepack/m,
  );
  assert.match(service, /^BindReadOnlyPaths=.*%h\/cairn-eval\/srt/m);
  assert.match(service, /^BindReadOnlyPaths=.*%h\/cairn-eval\/srt-settings\.json/m);
  assert.match(service, /^BindPaths=.*%h\/cairn-eval\/work/m);
  assert.match(service, /^BindPaths=.*%h\/\.local\/state\/cairn\/self-use/m);
  assert.match(service, /^InaccessiblePaths=-\/run\/docker\.sock -\/var\/run\/docker\.sock$/m);
  assert.match(service, /^TimeoutStartSec=3h$/m);
  assert.match(service, /^UMask=0077$/m);
  assert.match(service, /^Nice=10$/m);

  const execStart = service.split('\n').find((line) => line.startsWith('ExecStart='));
  assert.ok(execStart, 'weekly unit must define ExecStart');
  assert.match(
    execStart,
    /%h\/cairn-eval\/srt\/node_modules\/\.bin\/srt --settings %h\/cairn-eval\/srt-settings\.json/,
  );
  assert.match(execStart, /mkdir -p .*\/tmp\/claude/);
  assert.match(execStart, /%h\/cairn-eval\/work\/tmp/);
  assert.match(execStart, /TMPDIR=%h\/cairn-eval\/work\/tmp/);
  assert.match(
    execStart,
    /exec \/usr\/local\/bin\/pnpm --dir %h\/cairn-eval\/repo\/eval run eval:self-use-weekly -- --results %h\/\.local\/state\/cairn\/self-use\/daily\.json/,
  );
});

test('srt settings template allows Anthropic, OpenCode, Mac mini SSH, and unix sockets for OAR MCP bridges', () => {
  const settings = JSON.parse(readFileSync(srtSettingsPath, 'utf8'));
  assert.deepEqual(settings.network.allowedDomains, [
    'api.anthropic.com',
    'opencode.ai',
    '$MACMINI_SSH_HOST:22',
  ]);
  assert.deepEqual(settings.network.deniedDomains, []);
  assert.equal(settings.network.allowAllUnixSockets, true);
  assert.equal('allowAllUnixSockets' in settings, false);
  assert.deepEqual(settings.filesystem.denyRead, []);
  assert.deepEqual(settings.filesystem.denyWrite, []);
  assert.equal(settings.filesystem.allowWrite.includes('$HOME/cairn-eval/work'), true);
  assert.equal(settings.filesystem.allowWrite.includes('$HOME/.local/state/cairn/self-use'), true);
  assert.equal(settings.filesystem.allowWrite.includes('/tmp/claude'), true);
});

test('both units run from the stable eval checkout and never touch the product units', () => {
  for (const name of ['cairn-self-use-scorecard.service', 'cairn-self-use-weekly.service']) {
    const text = unit(name);
    assert.match(text, /%h\/cairn-eval\/repo/);
    assert.doesNotMatch(text, /\.claude\/worktrees/);
    assert.doesNotMatch(text, /cairn-(server|daemon|self-deploy|trace-store)/);
  }
});

test('scorecard and weekly units prepare only through eval-checkout.sh at the deployed sha via user-compatible oneshot ordering', () => {
  const scorecardText = unit('cairn-self-use-scorecard.service');
  assert.deepEqual(execStartPreLines('cairn-self-use-scorecard.service'), [
    'ExecStartPre=%h/cairn-eval/eval-checkout.sh',
  ]);
  assert.match(scorecardText, /^WorkingDirectory=-%h\/cairn-eval\/repo$/m);
  assert.doesNotMatch(scorecardText, /origin\/main/);

  const checkoutText = unit('cairn-self-use-checkout.service');
  assert.match(checkoutText, /^WorkingDirectory=-%h\/cairn-eval\/repo$/m);
  assert.match(checkoutText, /^ExecStart=%h\/cairn-eval\/eval-checkout\.sh --install$/m);
  assert.doesNotMatch(checkoutText, /ProtectHome=tmpfs/);
  assert.doesNotMatch(checkoutText, /=\+%h\//);
  assert.doesNotMatch(checkoutText, /origin\/main/);

  const weeklyText = unit('cairn-self-use-weekly.service');
  assert.deepEqual(execStartPreLines('cairn-self-use-weekly.service'), []);
  assert.match(weeklyText, /^Requires=cairn-self-use-checkout\.service$/m);
  assert.match(weeklyText, /^After=network-online\.target cairn-self-use-checkout\.service$/m);
  assert.match(weeklyText, /^Environment=HOME=%h\/cairn-eval\/work\/home$/m);
  assert.match(weeklyText, /^WorkingDirectory=-%h\/cairn-eval\/repo$/m);
  assert.doesNotMatch(weeklyText, /=\+%h\//);
  assert.doesNotMatch(weeklyText, /origin\/main/);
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

test('eval-checkout.sh is executable and installer sets up checkout, srt, and settings without origin/main', () => {
  assert.equal((statSync(checkoutScript).mode & 0o111) !== 0, true);
  const installer = readFileSync(installerPath, 'utf8');
  assert.doesNotMatch(installer, /origin\/main/);
  assert.doesNotMatch(installer, /remote get-url/);
  assert.match(installer, /eval-checkout\.sh/);
  assert.match(installer, /cairn-eval\/work/);
  assert.match(
    installer,
    /npm install --prefix ["']?\$HOME\/cairn-eval\/srt["']? --ignore-scripts @anthropic-ai\/sandbox-runtime@0\.0\.83/,
  );
  assert.match(installer, /self-use-srt-settings\.json/);
  assert.match(installer, /\$HOME\/cairn-eval\/srt-settings\.json/);
});

function installerFixture(t) {
  const root = makeTestTempDir('install-self-use-eval-');
  t.after(() => releaseTestTempDir(root));
  const home = join(root, 'home');
  const source = join(root, 'source');
  const bin = join(root, 'bin');
  const log = join(root, 'installer-calls.log');
  const deployedShaFile = join(root, 'DEPLOYED_SHA');
  mkdirSync(join(home, '.config', 'cairn'), { recursive: true });
  mkdirSync(source, { recursive: true });
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(home, '.config', 'cairn', 'self-use-acceptance.env'),
    'SELF_USE_ANTHROPIC_API_KEY=fixture\n',
  );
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
  executable(
    'npm',
    `#!/bin/sh
printf 'npm %s\\n' "$*" >> "$INSTALL_LOG"
prefix=
prev=
for arg in "$@"; do
  if [ "$prev" = --prefix ]; then prefix=$arg; fi
  prev=$arg
done
[ -n "$prefix" ] || exit 1
mkdir -p "$prefix/node_modules/.bin"
printf '#!/bin/sh\\nexit 0\\n' > "$prefix/node_modules/.bin/srt"
chmod +x "$prefix/node_modules/.bin/srt"
`,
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

function runInstaller(fixture, extraEnv = {}) {
  return spawnSync(installerPath, [], {
    env: { ...fixture.env, ...extraEnv },
    encoding: 'utf8',
  });
}

function assertInstallerFiles(fixture) {
  for (const name of [
    'cairn-self-use-checkout.service',
    'cairn-self-use-weekly.service',
    'cairn-self-use-weekly.timer',
    'cairn-code-exam-harvest-weekly.service',
    'cairn-code-exam-harvest-weekly.timer',
    'cairn-agent-soak.service',
    'cairn-agent-soak.timer',
    'cairn-desktop-idle.service',
    'cairn-desktop-idle.timer',
  ]) {
    assert.equal(
      readFileSync(join(fixture.home, '.config', 'systemd', 'user', name), 'utf8'),
      unit(name),
      `${name} must be installed from the current template`,
    );
  }
  const settingsPath = join(fixture.home, 'cairn-eval', 'srt-settings.json');
  assert.equal(existsSync(settingsPath), true, 'srt-settings.json must exist');
  const rendered = readFileSync(settingsPath, 'utf8');
  assert.equal(rendered.includes('$HOME'), false);
  assert.equal(rendered.includes('$MACMINI_SSH_HOST'), false);
  const settings = JSON.parse(rendered);
  assert.deepEqual(settings.network.allowedDomains, [
    'api.anthropic.com',
    'opencode.ai',
    '100.64.0.20:22',
  ]);
  assert.equal(settings.network.allowAllUnixSockets, true);
  assert.equal(
    existsSync(join(fixture.home, 'cairn-eval', 'work', 'home', '.cairn', 'tools')),
    true,
    'work/home/.cairn/tools mountpoint must exist for systemd BindReadOnlyPaths',
  );
  assert.equal(
    existsSync(join(fixture.home, 'cairn-eval', 'work', 'home', '.ssh')),
    true,
    'work/home/.ssh mountpoint must exist for systemd BindReadOnlyPaths',
  );
  assert.equal(
    existsSync(join(fixture.home, 'cairn-eval', 'work', 'home', '.cache', 'node', 'corepack')),
    true,
    'work/home/.cache/node/corepack mountpoint must exist for offline Corepack pnpm under ProtectHome=tmpfs',
  );
  assert.equal(
    settings.filesystem.allowWrite.includes(join(fixture.home, 'cairn-eval', 'work')),
    true,
  );
}

test('the weekly code-exam harvest unit runs free on Sundays before weekly eval with hardening (s217)', () => {
  const service = unit('cairn-code-exam-harvest-weekly.service');
  const timer = unit('cairn-code-exam-harvest-weekly.timer');
  assert.match(timer, /^OnCalendar=Sun \*-\*-\* 01:00:00 UTC$/m);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(service, /^ConditionEnvironment=!CI$/m);
  assert.match(service, /^Requires=cairn-self-use-checkout\.service$/m);
  assert.match(service, /^ProtectHome=tmpfs$/m);
  assert.match(service, /^PrivateTmp=yes$/m);
  assert.match(service, /^NoNewPrivileges=yes$/m);
  assert.match(service, /^MemoryMax=5G$/m);
  assert.match(service, /^MemorySwapMax=0$/m);
  assert.match(service, /^BindReadOnlyPaths=.*%h\/cairn-eval\/repo/m);
  assert.match(service, /^BindPaths=.*%h\/\.local\/state\/cairn\/self-use/m);
  assert.match(service, /^UMask=0077$/m);
  assert.match(service, /^Nice=10$/m);
  assert.doesNotMatch(service, /EnvironmentFile|self-use-acceptance/);
  assert.doesNotMatch(service, /\.claude\/worktrees/);
  assert.doesNotMatch(service, /cairn-(server|daemon|self-deploy|trace-store)/);
  assert.match(service, /eval:code-exam-harvest-weekly/);
  assert.match(service, /code-exam-history\.json/);
});

test('installer actually installs updated units, settings, checkout and srt in a fresh home', (t) => {
  const fixture = installerFixture(t);
  const result = runInstaller(fixture, { CAIRN_MACMINI_HOST: '100.64.0.20' });
  assert.equal(result.status, 0, result.stderr);
  assertInstallerFiles(fixture);
  assert.equal(
    existsSync(join(fixture.home, 'cairn-eval', 'srt', 'node_modules', '.bin', 'srt')),
    true,
  );
  assert.equal(git(join(fixture.home, 'cairn-eval', 'repo'), ['rev-parse', 'HEAD']), fixture.sha);
  const calls = readFileSync(fixture.log, 'utf8');
  assert.match(calls, /systemctl --user daemon-reload/);
  assert.match(calls, /systemctl --user enable --now/);
  assert.match(calls, /npm install --prefix/);
  assert.match(calls, /pnpm --dir/);
});

test('installer still leaves updated units and settings behind when dependency installation fails', (t) => {
  const fixture = installerFixture(t);
  const result = runInstaller(fixture, {
    FAKE_PNPM_STATUS: '1',
    CAIRN_MACMINI_HOST: '100.64.0.20',
  });
  assert.notEqual(result.status, 0);
  assertInstallerFiles(fixture);
  assert.match(readFileSync(fixture.log, 'utf8'), /systemctl --user daemon-reload/);
});
