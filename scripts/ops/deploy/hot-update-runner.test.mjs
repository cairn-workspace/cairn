import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync as realMkdirSync,
  mkdtempSync as realMkdtempSync,
  readFileSync as realReadFileSync,
  rmSync as realRmSync,
  writeFileSync as realWriteFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { posix } from 'node:path';
import test from 'node:test';
import {
  assertStampIsNewer,
  compareSemver,
  isValidSemver,
  parseAccessTokenContent,
  parseArgs,
  resolveCommitTime,
  runHotUpdate,
  stampVersion,
  TARGETS,
  waitForRunnerReady,
} from './hot-update-runner.mjs';

const SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const OTHER_SHA = '123456abcdef7890123456abcdef7890123456ab';
const COMMIT_TIME_SEC = 1_796_906_096;
const COMMIT_TIME = '20261210123456';
const STAMP = `0.2.0-hot.${COMMIT_TIME}.gabcdef1`;
const TOKEN = 'fixture-owner-token';
const FIXED_NOW = Date.UTC(2026, 11, 10, 12, 34, 56, 789);
const SNAPSHOT = '20261210T123456789Z';
const REPO_ROOT = posix.resolve(import.meta.dirname, '../../..');

function machineCapabilitiesPath(repoRoot) {
  return posix.join(repoRoot, 'packages/shared/src/protocol/machine-capabilities.ts');
}

function runnerProtocolPath(repoRoot) {
  return posix.join(repoRoot, 'packages/shared/src/protocol/runner-protocol.ts');
}

const RUNNER_PROTOCOL_SOURCE = realReadFileSync(runnerProtocolPath(REPO_ROOT), 'utf8');

function protocolWindowFromSource(source) {
  const constantValue = (name) => {
    const match = new RegExp(`export\\s+const\\s+${name}\\s*=\\s*(\\d+)\\s*;`).exec(source);
    assert.ok(match, `missing ${name} in test fixture source`);
    return Number(match[1]);
  };
  return {
    min: constantValue('MIN_SUPPORTED_RUNNER_PROTOCOL'),
    max: constantValue('RUNNER_PROTOCOL_VERSION'),
  };
}

const CURRENT_PROTOCOL_WINDOW = protocolWindowFromSource(RUNNER_PROTOCOL_SOURCE);

function installCapabilities(protocolVersion = CURRENT_PROTOCOL_WINDOW.min) {
  return { runnerReleaseVersion: STAMP, runnerProtocolVersion: protocolVersion };
}

function joinImportMetaPath(name) {
  return posix.join(import.meta.dirname, name);
}

const TARGET_PATHS = {
  'tw-dev': {
    installDir: '/home/alice/cairn-runner',
    cairnHome: '/home/alice/.cairn',
    machineName: 'tw-dev',
  },
  macmini: {
    installDir: '/Users/alice/.cairn-runner',
    cairnHome: '/Users/alice/.cairn',
    machineName: 'macmini.local',
  },
  macbook: {
    installDir: '/Users/alice/.cairn-runner',
    cairnHome: '/Users/alice/.cairn',
    machineName: 'macbook.local',
  },
};

function parentOf(path) {
  return posix.dirname(path);
}

class MemoryFs {
  constructor(effects) {
    this.effects = effects;
    this.files = new Map();
    this.dirs = new Set(['/']);
    this.quiet = false;
  }

  effect(op, path, extra = undefined) {
    if (!this.quiet) this.effects.push({ type: 'fs', op, path, ...extra });
  }

  mkdirSync(path, opts = {}) {
    if (opts.recursive === true) {
      let current = path.startsWith('/') ? '/' : '';
      for (const part of path.split('/').filter(Boolean)) {
        current = current === '/' ? `/${part}` : `${current}/${part}`;
        this.dirs.add(current);
      }
    } else {
      if (!this.dirs.has(parentOf(path))) throw new Error(`missing parent: ${path}`);
      this.dirs.add(path);
    }
    this.effect('mkdir', path);
  }

  writeFileSync(path, contents) {
    if (!this.dirs.has(parentOf(path))) throw new Error(`missing parent for write: ${path}`);
    this.files.set(path, String(contents));
    this.effect('writeFile', path);
  }

  readFileSync(path, encoding = 'utf8') {
    void encoding;
    if (!this.files.has(path)) throw new Error(`missing file: ${path}`);
    return this.files.get(path);
  }

  existsSync(path) {
    return this.files.has(path) || this.dirs.has(path);
  }

  readdirSync(path) {
    if (!this.dirs.has(path)) throw new Error(`missing directory: ${path}`);
    const prefix = path === '/' ? '/' : `${path}/`;
    const names = new Set();
    const addChildren = (entry) => {
      if (entry === path || !entry.startsWith(prefix)) return;
      const rest = entry.slice(prefix.length);
      if (rest === '') return;
      names.add(rest.split('/')[0]);
    };
    for (const entry of this.dirs) addChildren(entry);
    for (const entry of this.files.keys()) addChildren(entry);
    return [...names].sort();
  }

  copyFileSync(source, destination) {
    if (!this.files.has(source)) throw new Error(`missing copy source: ${source}`);
    if (!this.dirs.has(parentOf(destination))) {
      throw new Error(`missing copy destination parent: ${destination}`);
    }
    this.files.set(destination, this.files.get(source));
    this.effect('copyFile', destination, { source });
  }

  renameSync(source, destination) {
    if (!this.existsSync(source)) throw new Error(`missing rename source: ${source}`);
    if (!this.dirs.has(parentOf(destination))) {
      throw new Error(`missing rename destination parent: ${destination}`);
    }
    if (this.files.has(source)) {
      this.files.set(destination, this.files.get(source));
      this.files.delete(source);
    } else {
      const prefix = `${source}/`;
      const movedDirs = [...this.dirs].filter(
        (entry) => entry === source || entry.startsWith(prefix),
      );
      for (const entry of movedDirs) {
        this.dirs.delete(entry);
        this.dirs.add(
          entry === source ? destination : `${destination}/${entry.slice(prefix.length)}`,
        );
      }
      for (const [entry, contents] of [...this.files.entries()]) {
        if (entry === source || entry.startsWith(prefix)) {
          this.files.delete(entry);
          this.files.set(
            entry === source ? destination : `${destination}/${entry.slice(prefix.length)}`,
            contents,
          );
        }
      }
    }
    this.effect('rename', destination, { source });
  }

  rmSync(path, opts = {}) {
    void opts;
    this.effect('rm', path);
    if (!this.existsSync(path)) return;
    const prefix = `${path}/`;
    for (const entry of [...this.files.keys()]) {
      if (entry === path || entry.startsWith(prefix)) this.files.delete(entry);
    }
    for (const entry of [...this.dirs]) {
      if (entry !== '/' && (entry === path || entry.startsWith(prefix))) this.dirs.delete(entry);
    }
  }

  copyTree(source, destination) {
    if (!this.existsSync(source)) throw new Error(`missing tree source: ${source}`);
    this.mkdirSync(destination, { recursive: true });
    const prefix = `${source}/`;
    for (const entry of [...this.dirs]) {
      if (entry.startsWith(prefix)) {
        this.mkdirSync(`${destination}/${entry.slice(prefix.length)}`, { recursive: true });
      }
    }
    for (const [entry, contents] of [...this.files.entries()]) {
      if (entry.startsWith(prefix)) {
        this.writeFileSync(`${destination}/${entry.slice(prefix.length)}`, contents);
      }
    }
  }
}

function quotedTokens(command) {
  return [...command.matchAll(/'([^']*)'/g)].map((match) => match[1]);
}

const SSH_SH_PREFIX = '/bin/sh -c ';

function unquoteShellWord(text) {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'") {
      i += 1;
      while (i < text.length && text[i] !== "'") {
        out += text[i];
        i += 1;
      }
      i += 1;
    } else if (ch === '\\') {
      out += text[i + 1] ?? '';
      i += 2;
    } else {
      out += ch;
      i += 1;
    }
  }
  return out;
}

function sshRemoteScript(args) {
  const remote = args.slice(1).join(' ');
  if (!remote.startsWith(SSH_SH_PREFIX)) return remote;
  return unquoteShellWord(remote.slice(SSH_SH_PREFIX.length));
}

function makeHarness({
  target = 'tw-dev',
  sha = SHA,
  restartFails = false,
  restartFailures = 0,
  skipLocalCopy = false,
  rsyncDrops: rsyncDropsOption = 0,
  stageRunnerScript = 'const platform = process.env.PLATFORM ?? process.platform;\n',
  stagedProtocolVersion = CURRENT_PROTOCOL_WINDOW.min,
  macOldChildHoldsLockForProbes = 0,
  macNewRunnerExe: macNewRunnerExeOverride = undefined,
} = {}) {
  const effects = [];
  let rsyncDrops = rsyncDropsOption;
  const fs = new MemoryFs(effects);
  const paths = TARGET_PATHS[target];
  fs.mkdirSync(paths.cairnHome, { recursive: true });
  fs.mkdirSync(posix.join(paths.cairnHome, 'self-update'), { recursive: true });
  fs.writeFileSync(
    posix.join(paths.cairnHome, 'self-update', 'state.json'),
    `${JSON.stringify({ activeVersion: '0.1.1271', previousVersion: null })}\n`,
  );
  fs.mkdirSync(posix.join(paths.installDir, 'dist'), { recursive: true });
  fs.writeFileSync(
    posix.join(paths.installDir, 'dist', 'cli.mjs'),
    'var DAEMON_BUILD_RELEASE_VERSION = "0.1.1271";\n',
  );
  fs.mkdirSync('/', { recursive: true });
  fs.writeFileSync('/token', `CAIRN_TOKEN="${TOKEN}"\n`);
  fs.mkdirSync(posix.dirname(runnerProtocolPath(REPO_ROOT)), { recursive: true });
  fs.writeFileSync(runnerProtocolPath(REPO_ROOT), RUNNER_PROTOCOL_SOURCE);
  effects.length = 0;

  const silently = (fn) => {
    fs.quiet = true;
    try {
      return fn();
    } finally {
      fs.quiet = false;
    }
  };
  let now = FIXED_NOW;
  let runnerLastSeenAt = FIXED_NOW - 60_000;
  let restartCount = 0;
  let runnerReleaseVersion = null;
  let runnerProtocolVersion = 0;
  const noteRestart = () => {
    restartCount += 1;
    runnerLastSeenAt = now + 1;
    try {
      const bundled = fs.readFileSync(posix.join(paths.installDir, 'dist', 'cli.mjs'), 'utf8');
      runnerReleaseVersion =
        /DAEMON_BUILD_RELEASE_VERSION\s*=\s*["']([^"']+)["']/.exec(bundled)?.[1] ?? null;
      runnerProtocolVersion = runnerReleaseVersion === STAMP ? stagedProtocolVersion : 0;
    } catch {
      runnerReleaseVersion = null;
      runnerProtocolVersion = 0;
    }
  };
  let macOldChildProbesRemaining = macOldChildHoldsLockForProbes;
  const isSshDarwinTarget = target === 'macmini' || target === 'macbook';
  let macJobRunning = isSshDarwinTarget;
  const macOldChildExe = `${paths.installDir}/dist/cli.mjs`;
  const macNewRunnerExe = macNewRunnerExeOverride ?? `${paths.installDir}/bin/cairn`;
  let macNextRunnerPid = 7102;
  let macLock = isSshDarwinTarget ? { kind: 'current', pid: 7101, exe: macOldChildExe } : null;
  let macProbeCount = 0;
  let macKickstartKillCount = 0;
  let macKickstartPlainCount = 0;
  const probeMacRunner = () => {
    macProbeCount += 1;
    const lock = macLock;
    const output = [
      `LOCK_PID=${lock === null ? 'none' : lock.pid}`,
      `PID_ALIVE=${lock === null ? 'no' : 'yes'}`,
      `PID_EXE=${lock === null ? '' : lock.exe}`,
      `JOB_RUNNING=${macJobRunning ? 'yes' : 'no'}`,
      '',
    ].join('\n');
    if (lock?.kind === 'old') {
      macOldChildProbesRemaining -= 1;
      if (macOldChildProbesRemaining === 0) macLock = null;
    }
    return output;
  };
  const startNewMacRunner = () => {
    macJobRunning = true;
    macLock = { kind: 'new', pid: macNextRunnerPid, exe: macNewRunnerExe };
    macNextRunnerPid += 1;
    noteRestart();
  };
  const startMacAfterKillRestart = () => {
    macKickstartKillCount += 1;
    if (macOldChildProbesRemaining > 0) {
      macJobRunning = false;
      macLock = { kind: 'old', pid: macLock?.pid ?? 7101, exe: macOldChildExe };
      return;
    }
    startNewMacRunner();
  };
  const startMacWithoutKill = () => {
    macKickstartPlainCount += 1;
    if (macLock?.kind === 'old') {
      macJobRunning = false;
      return;
    }
    startNewMacRunner();
  };
  let remainingRestartFailures = restartFailures;
  const restartShouldFail = () => {
    if (remainingRestartFailures > 0) {
      remainingRestartFailures -= 1;
      return true;
    }
    return restartFails;
  };
  const exec = async (cmd, args, opts = {}) => {
    effects.push({
      type: 'exec',
      cmd,
      args: [...args],
      input: opts.input,
      cwd: opts.cwd,
      env: opts.env,
    });
    if (cmd === 'git' && args[0] === 'rev-parse') return { stdout: `${sha}\n`, stderr: '' };
    if (cmd === 'git' && args[0] === 'show') {
      return { stdout: `${COMMIT_TIME_SEC}\n`, stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'worktree' && args[1] === 'add') {
      silently(() => {
        fs.mkdirSync(args[3], { recursive: true });
        const stageScript = posix.join(args[3], 'scripts/ops/release/stage-runner.mjs');
        fs.mkdirSync(posix.dirname(stageScript), { recursive: true });
        fs.writeFileSync(stageScript, stageRunnerScript);
      });
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'git' && args[0] === 'worktree' && args[1] === 'remove') {
      silently(() => fs.rmSync(args[3], { recursive: true, force: true }));
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'node' && args.includes('scripts/ops/release/stage-runner.mjs')) {
      const staged = posix.join(opts.cwd, 'apps/daemon/.staged-runner/dist/cli.mjs');
      silently(() => fs.mkdirSync(posix.dirname(staged), { recursive: true }));
      silently(() => fs.writeFileSync(staged, `var DAEMON_BUILD_RELEASE_VERSION = "${STAMP}";\n`));
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'pnpm' || cmd === 'node') return { stdout: '', stderr: '' };
    if (cmd === 'cp') {
      if (!skipLocalCopy) silently(() => fs.copyTree(args[1], args[2]));
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'systemctl') {
      if (restartShouldFail()) throw new Error('restart failed');
      noteRestart();
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'rsync') {
      if (rsyncDrops > 0) {
        rsyncDrops -= 1;
        throw Object.assign(new Error('rsync: connection unexpectedly closed'), { exitCode: 255 });
      }
      const source = args.at(-2).replace(/\/$/, '');
      const destination = args
        .at(-1)
        .replace(/^[^:]+:/, '')
        .replace(/\/$/, '');
      if (!skipLocalCopy) {
        silently(() => {
          fs.rmSync(destination, { recursive: true, force: true });
          fs.copyTree(source, destination);
        });
      }
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'ssh') {
      const remote = sshRemoteScript(args);
      if (remote.startsWith('if [ -d ')) {
        const [seed, , destination] = quotedTokens(remote);
        silently(() => {
          if (!skipLocalCopy && fs.existsSync(seed)) fs.copyTree(seed, destination);
          else fs.mkdirSync(destination, { recursive: true });
        });
        return { stdout: '', stderr: '' };
      }
      if (remote.startsWith('if [ -e ')) {
        const path = quotedTokens(remote)[0];
        return { stdout: fs.existsSync(path) ? 'yes' : 'no', stderr: '' };
      }
      if (remote.startsWith('ls -1 ')) {
        const path = quotedTokens(remote)[0];
        const entries = fs.readdirSync(path);
        return { stdout: entries.length === 0 ? '' : `${entries.join('\n')}\n`, stderr: '' };
      }
      if (isMacRunnerLockProbe(remote)) {
        return { stdout: probeMacRunner(), stderr: '' };
      }
      if (remote.startsWith('cat > ')) {
        const path = quotedTokens(remote)[0];
        silently(() => fs.writeFileSync(path, opts.input ?? ''));
        return { stdout: '', stderr: '' };
      }
      if (remote.startsWith('cat ')) {
        const path = quotedTokens(remote)[0];
        return { stdout: fs.readFileSync(path, 'utf8'), stderr: '' };
      }
      if (remote.startsWith('mkdir -p ')) {
        silently(() => fs.mkdirSync(quotedTokens(remote)[0], { recursive: true }));
        return { stdout: '', stderr: '' };
      }
      if (remote.startsWith('cp -p ')) {
        const [source, destination] = quotedTokens(remote);
        silently(() => fs.copyFileSync(source, destination));
        return { stdout: '', stderr: '' };
      }
      if (remote.startsWith('set -e; mv ')) {
        const tokens = quotedTokens(remote);
        const [installDir, backupPath, , snapshotName, pointerPath, , , hotNew] = tokens;
        silently(() => {
          fs.renameSync(installDir, backupPath);
          try {
            fs.writeFileSync(pointerPath, `${snapshotName}\n`);
            fs.renameSync(hotNew, installDir);
          } catch (error) {
            if (fs.existsSync(backupPath)) {
              fs.renameSync(backupPath, installDir);
              error.exitCode = 42;
            }
            throw error;
          }
        });
        return { stdout: '', stderr: '' };
      }
      if (remote.startsWith('set -e; printf ')) {
        const tokens = quotedTokens(remote);
        const [, snapshotName, pointerPath, hotNew, installDir] = tokens;
        silently(() => {
          fs.writeFileSync(pointerPath, `${snapshotName}\n`);
          fs.renameSync(hotNew, installDir);
        });
        return { stdout: '', stderr: '' };
      }
      if (remote.startsWith('mv ')) {
        const [source, destination] = quotedTokens(remote);
        silently(() => fs.renameSync(source, destination));
        return { stdout: '', stderr: '' };
      }
      if (remote.startsWith('rm -rf ')) {
        silently(() => fs.rmSync(quotedTokens(remote)[0], { recursive: true, force: true }));
        return { stdout: '', stderr: '' };
      }
      if (remote === 'launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon') {
        if (restartShouldFail()) throw new Error('restart failed');
        startMacAfterKillRestart();
        return { stdout: '', stderr: '' };
      }
      if (remote === 'launchctl kickstart gui/$(id -u)/com.xiechimon.cairn-daemon') {
        if (restartShouldFail()) throw new Error('restart failed');
        startMacWithoutKill();
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected ssh command: ${remote}`);
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`);
  };

  return {
    effects,
    fs,
    paths,
    exec,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    runnerLastSeenAt: () =>
      restartCount === 0 ? runnerLastSeenAt : Math.max(runnerLastSeenAt, now + 1),
    restartCount: () => restartCount,
    runnerCapabilities: () => ({
      ...(runnerReleaseVersion === null ? {} : { runnerReleaseVersion }),
      runnerProtocolVersion,
    }),
    macProbeCount: () => macProbeCount,
    macKickstartKillCount: () => macKickstartKillCount,
    macKickstartPlainCount: () => macKickstartPlainCount,
    macLock: () => macLock,
  };
}

function machineForHarness(harness) {
  return () => ({
    id: `machine-${harness.paths.machineName}`,
    name: harness.paths.machineName,
    online: true,
    lastSeenAt: harness.runnerLastSeenAt(),
    capabilities: harness.runnerCapabilities(),
  });
}

function hotDeps(harness, overrides = {}) {
  return {
    exec: harness.exec,
    fs: harness.fs,
    makeTempDir: () => {
      harness.fs.mkdirSync('/tmp/cairn-hot-test', { recursive: true });
      return '/tmp/cairn-hot-test';
    },
    now: harness.now,
    sleep: harness.sleep,
    pollIntervalMs: 1,
    platform: 'linux',
    env: { PATH: '/usr/bin:/bin' },
    ...overrides,
  };
}

function baseOpts(target, serverUrl, extra = {}) {
  return {
    target,
    sha: SHA,
    serverUrl,
    tokenFile: '/token',
    readyTimeoutSec: 1,
    ...extra,
  };
}

async function startApiStub({ machineForPoll }) {
  const requests = [];
  let polls = 0;
  const server = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/teams') {
      res.end(JSON.stringify([{ id: 'team-1', name: 'team' }]));
      return;
    }
    if (req.url === '/api/teams/team-1/machines') {
      polls += 1;
      const reported = machineForPoll(polls);
      res.end(JSON.stringify(Array.isArray(reported) ? reported : [reported]));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolveClose) => server.close(resolveClose)),
  };
}

function isMacRunnerLockProbe(remote) {
  return (
    remote.includes('runner.lock') &&
    remote.includes('ps -ww -o args=') &&
    remote.includes('launchctl print')
  );
}

function mutationEffects(harness) {
  const labels = [];
  for (const effect of harness.effects) {
    if (effect.type === 'fs') {
      if (!effect.path.startsWith('/tmp/cairn-hot-test'))
        labels.push(`fs:${effect.op}:${effect.path}`);
      continue;
    }
    if (effect.cmd === 'cp') labels.push(`exec:cp:${effect.args[1]}->${effect.args[2]}`);
    if (effect.cmd === 'systemctl') labels.push(`exec:systemctl:${effect.args.join(' ')}`);
    if (effect.cmd === 'rsync') labels.push('exec:rsync');
    if (effect.cmd === 'ssh') {
      const remote = sshRemoteScript(effect.args);
      if (remote.startsWith('if [ -d ')) {
        const [seed, , destination] = quotedTokens(remote);
        labels.push(`ssh:seed:${seed}->${destination}`);
      } else if (remote.startsWith('cat > ')) labels.push(`ssh:write:${quotedTokens(remote)[0]}`);
      else if (remote.startsWith('mkdir -p ')) labels.push(`ssh:mkdir:${quotedTokens(remote)[0]}`);
      else if (remote.startsWith('cp -p ')) {
        const [source, destination] = quotedTokens(remote);
        labels.push(`ssh:cp:${source}->${destination}`);
      } else if (remote.startsWith('mv ')) {
        const [source, destination] = quotedTokens(remote);
        labels.push(`ssh:mv:${source}->${destination}`);
      } else if (remote.startsWith('set -e;')) labels.push('ssh:atomic-swap');
      else if (remote.startsWith('rm -rf ')) labels.push(`ssh:rm:${quotedTokens(remote)[0]}`);
      else if (isMacRunnerLockProbe(remote)) labels.push('ssh:probe-runner-lock');
      else if (remote.startsWith('launchctl ')) labels.push(`ssh:${remote}`);
    }
  }
  return labels;
}

function runnerCliFixture({ version = '0.1.1271', protocolVersion } = {}) {
  return `var DAEMON_BUILD_RELEASE_VERSION = "${version}";\n${
    protocolVersion == null ? '' : `var RUNNER_PROTOCOL_VERSION = ${protocolVersion};\n`
  }`;
}

function seedSnapshot(
  harness,
  target,
  name = SNAPSHOT,
  { protocolVersion = CURRENT_PROTOCOL_WINDOW.min, pointer = true } = {},
) {
  const paths = TARGET_PATHS[target];
  const snapshotDir = posix.join(paths.cairnHome, 'hot-update', 'snapshots', name);
  harness.fs.mkdirSync(posix.join(snapshotDir, 'runner', 'dist'), { recursive: true });
  harness.fs.writeFileSync(
    posix.join(snapshotDir, 'runner', 'dist', 'cli.mjs'),
    runnerCliFixture({ protocolVersion }),
  );
  harness.fs.writeFileSync(
    posix.join(snapshotDir, 'state.json'),
    `${JSON.stringify({ activeVersion: '0.1.1271', previousVersion: null })}\n`,
  );
  harness.fs.writeFileSync(
    posix.join(snapshotDir, 'meta.json'),
    `${JSON.stringify({
      target,
      installDir: paths.installDir,
      previousVersion: '0.1.1271',
      sha: SHA,
      version: STAMP,
      stateJsonPresent: true,
      installDirPresent: true,
    })}\n`,
  );
  harness.fs.mkdirSync(posix.join(paths.cairnHome, 'hot-update'), { recursive: true });
  if (pointer) {
    harness.fs.writeFileSync(
      posix.join(paths.cairnHome, 'hot-update', 'last-snapshot'),
      `${name}\n`,
    );
  }
  harness.effects.length = 0;
  return snapshotDir;
}

test('parseArgs accepts valid forms and defaults, and rejects invalid arguments', () => {
  const parsed = parseArgs(['--target', 'tw-dev']);
  assert.equal(parsed.target, 'tw-dev');
  assert.equal(parsed.sha, undefined);
  assert.equal(parsed.dryRun, false);
  assert.equal(parsed.rollback, false);
  assert.equal(parsed.serverUrl, 'http://127.0.0.1:8787');
  assert.equal(parsed.readyTimeoutSec, 180);

  const full = parseArgs([
    '--target=macmini',
    '--sha',
    SHA,
    '--dry-run',
    '--machine-name',
    'other-machine',
    '--server-url',
    'http://example.test:8787',
    '--token-file',
    '/tmp/token',
    '--ready-timeout-sec',
    '9',
  ]);
  assert.equal(full.target, 'macmini');
  assert.equal(full.sha, SHA);
  assert.equal(full.dryRun, true);
  assert.equal(full.machineName, 'other-machine');
  assert.equal(full.readyTimeoutSec, 9);
  assert.equal(parseArgs(['--help']).help, true);

  assert.throws(() => parseArgs([]), /--target/);
  assert.throws(() => parseArgs(['--target', 'windows']), /Invalid --target/);
  assert.throws(() => parseArgs(['--target', 'tw-dev', '--rollback', '--sha', SHA]), /together/);
  assert.throws(() => parseArgs(['--target', 'tw-dev', '--wat']), /Unknown option/);
  assert.throws(
    () => parseArgs(['--target', 'tw-dev', '--ready-timeout-sec', '0']),
    /ready-timeout-sec/,
  );
  assert.throws(() => parseArgs(['--target', 'tw-dev', '--sha']), /requires a value/);
});

test('macbook is a first-class target and every target name comes from TARGETS', () => {
  const targetNames = Object.keys(TARGETS);
  assert.ok(targetNames.includes('macbook'));
  for (const name of targetNames) {
    assert.equal(parseArgs(['--target', name]).target, name);
  }
  assert.deepEqual(TARGETS.macbook, {
    installDir: '/Users/alice/.cairn-runner',
    cairnHome: '/Users/alice/.cairn',
    machineName: 'macbook.local',
    platform: 'darwin',
    arch: 'arm64',
    sshHost: 'macbook',
    restartCommand: [
      'ssh',
      'macbook',
      'launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon',
    ],
  });

  assert.throws(
    () => parseArgs(['--target', 'windows']),
    (error) =>
      /Invalid --target/.test(error.message) &&
      targetNames.every((name) => error.message.includes(name)),
  );
  assert.throws(
    () => parseArgs([]),
    (error) => targetNames.every((name) => error.message.includes(name)),
  );

  const help = spawnSync(
    process.execPath,
    [joinImportMetaPath('hot-update-runner.mjs'), '--help'],
    { encoding: 'utf8' },
  );
  assert.equal(help.status, 0);
  for (const name of targetNames) assert.match(help.stdout, new RegExp(name));
});

test('resolveCommitSha rejects values that do not resolve to a full commit', async () => {
  const harness = makeHarness();
  await assert.rejects(
    runHotUpdate(baseOpts('tw-dev', 'http://127.0.0.1:9', { sha: 'not-a-sha', dryRun: true }), {
      ...hotDeps(harness),
      exec: async () => {
        throw new Error('unknown revision');
      },
    }),
    /did not resolve to a full 40-hex commit/,
  );
  await assert.rejects(
    runHotUpdate(baseOpts('tw-dev', 'http://127.0.0.1:9', { sha: 'abcdef1', dryRun: true }), {
      ...hotDeps(harness),
      exec: async () => ({ stdout: 'abcdef1\n', stderr: '' }),
    }),
    /did not resolve to a full 40-hex commit/,
  );
});

test('resolveCommitTime reads git commit time and rejects garbage', async () => {
  const calls = [];
  const exec = async (cmd, args, opts = {}) => {
    calls.push({ cmd, args: [...args], cwd: opts.cwd });
    return { stdout: `${COMMIT_TIME_SEC}\n`, stderr: '' };
  };
  assert.equal(await resolveCommitTime(SHA, { exec, repoRoot: '/repo' }), COMMIT_TIME_SEC);
  assert.deepEqual(calls, [
    { cmd: 'git', args: ['show', '-s', '--format=%ct', SHA], cwd: '/repo' },
  ]);
  await assert.rejects(
    resolveCommitTime(SHA, {
      exec: async () => ({ stdout: 'not-a-time\n', stderr: '' }),
      repoRoot: '/repo',
    }),
    /did not resolve to an integer commit time/,
  );
});

test('CLI exits 2 for a bad sha value', () => {
  const result = spawnSync(
    process.execPath,
    [
      joinImportMetaPath('hot-update-runner.mjs'),
      '--target',
      'tw-dev',
      '--sha',
      'not-a-sha',
      '--dry-run',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assert.match(result.stdout, /did not resolve to a full 40-hex commit/);
});

test('stampVersion is strict semver, above the published feed, and commit-specific', () => {
  assert.equal(stampVersion(SHA, COMMIT_TIME_SEC), STAMP);
  assert.equal(isValidSemver(STAMP), true);
  assert.ok(compareSemver(STAMP, '0.1.1271') > 0);
  assert.notEqual(stampVersion(SHA, COMMIT_TIME_SEC), stampVersion(OTHER_SHA, COMMIT_TIME_SEC));
  assert.equal(stampVersion(OTHER_SHA, COMMIT_TIME_SEC), `0.2.0-hot.${COMMIT_TIME}.g123456a`);
});

test('stampVersion orders newer commits ahead even when sha7 sorts lower', () => {
  const olderSha = `87b864f${'0'.repeat(33)}`;
  const newerSha = `732fc59${'0'.repeat(33)}`;
  const olderStamp = stampVersion(olderSha, COMMIT_TIME_SEC - 96);
  const newerStamp = stampVersion(newerSha, COMMIT_TIME_SEC);
  assert.equal(olderStamp, '0.2.0-hot.20261210123320.g87b864f');
  assert.equal(newerStamp, `0.2.0-hot.${COMMIT_TIME}.g732fc59`);
  assert.ok(compareSemver(newerStamp, olderStamp) > 0);
  assert.equal(isValidSemver(newerStamp), true);
  assert.doesNotThrow(() => assertStampIsNewer(newerStamp, ['0.1.1271']));
});

test('stampVersion keeps sha7 leading zeros in the alphanumeric suffix', () => {
  const zeroPrefixedSha = `0123456${'0'.repeat(33)}`;
  const stamp = stampVersion(zeroPrefixedSha, COMMIT_TIME_SEC);
  assert.equal(stamp, `0.2.0-hot.${COMMIT_TIME}.g0123456`);
  assert.equal(isValidSemver(stamp), true);
  assert.doesNotThrow(() => assertStampIsNewer(stamp, ['0.1.1271']));
});

test('parseAccessTokenContent accepts assignment, quoted assignment, and bare token forms', () => {
  assert.equal(parseAccessTokenContent(`# comment\nCAIRN_TOKEN=${TOKEN}\n`), TOKEN);
  assert.equal(parseAccessTokenContent(`CAIRN_TOKEN="${TOKEN}"\n`), TOKEN);
  assert.equal(parseAccessTokenContent(`CAIRN_TOKEN='${TOKEN}'\n`), TOKEN);
  assert.equal(parseAccessTokenContent(`# comment\n${TOKEN}\n`), TOKEN);
});

test('an empty owner token rejects install before sha resolution, build, or target mutation', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  harness.fs.writeFileSync('/token', 'CAIRN_TOKEN=""\n');
  harness.effects.length = 0;
  let execCalled = false;
  const exec = async (cmd, args, opts) => {
    execCalled = true;
    return harness.exec(cmd, args, opts);
  };

  await assert.rejects(
    runHotUpdate(baseOpts('tw-dev', 'http://127.0.0.1:9'), hotDeps(harness, { exec })),
    /No Cairn owner token found in \/token/,
  );
  assert.equal(execCalled, false);
  assert.deepEqual(harness.effects, []);
});

test('an empty owner token rejects rollback before reading or mutating the snapshot', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  seedSnapshot(harness, 'tw-dev');
  harness.fs.writeFileSync('/token', '\n');
  harness.effects.length = 0;
  let execCalled = false;
  const exec = async (cmd, args, opts) => {
    execCalled = true;
    return harness.exec(cmd, args, opts);
  };

  await assert.rejects(
    runHotUpdate(
      baseOpts('tw-dev', 'http://127.0.0.1:9', { rollback: true, sha: undefined }),
      hotDeps(harness, { exec }),
    ),
    /No Cairn owner token found in \/token/,
  );
  assert.equal(execCalled, false);
  assert.deepEqual(harness.effects, []);
});

test('dry-run prints a complete plan while performing no mutating effect', async () => {
  const harness = makeHarness();
  const result = await runHotUpdate(
    baseOpts('tw-dev', 'http://127.0.0.1:9', { dryRun: true }),
    hotDeps(harness),
  );
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.sha, SHA);
  assert.equal(result.version, STAMP);
  assert.equal(result.installDir, '/home/alice/cairn-runner');
  assert.deepEqual(result.restartCommand, ['systemctl', '--user', 'restart', 'cairn-daemon']);
  assert.equal(result.readiness.machineName, 'tw-dev');
  assert.equal(result.readiness.restartedAt, '<captured immediately after restart returns>');
  assert.equal(
    result.readiness.condition,
    `online === true && lastSeenAt >= restartedAt && capabilities.runnerReleaseVersion === "${STAMP}" && (capabilities.runnerProtocolVersion ?? 0) >= ${CURRENT_PROTOCOL_WINDOW.min} && (capabilities.runnerProtocolVersion ?? 0) <= ${CURRENT_PROTOCOL_WINDOW.max}`,
  );
  assert.deepEqual(result.readiness.protocolWindow, {
    min: CURRENT_PROTOCOL_WINDOW.min,
    max: CURRENT_PROTOCOL_WINDOW.max,
  });
  assert.equal(result.readiness.version, STAMP);
  assert.equal(result.build.steps.length, 3);
  assert.deepEqual(
    harness.effects.filter((effect) => effect.type !== 'exec' || effect.cmd !== 'git'),
    [],
  );
});

test('tw-dev install performs snapshot, local copy, atomic rename swap, pointer write, and systemctl restart in order', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  const api = await startApiStub({
    machineName: 'tw-dev',
    machineForPoll: machineForHarness(harness),
  });
  try {
    const result = await runHotUpdate(baseOpts('tw-dev', api.url), hotDeps(harness));
    assert.equal(result.ok, true);
    assert.equal(result.version, STAMP);
    const buildEffect = harness.effects.find(
      (effect) => effect.cmd === 'pnpm' && effect.args.includes('build'),
    );
    const stageEffect = harness.effects.find(
      (effect) =>
        effect.cmd === 'node' && effect.args.includes('scripts/ops/release/stage-runner.mjs'),
    );
    assert.equal(buildEffect?.env?.CAIRN_BUILD_VERSION, STAMP);
    assert.equal(stageEffect?.env?.PLATFORM, 'linux');
    assert.equal(stageEffect?.env?.ARCH, 'x64');
  } finally {
    await api.close();
  }

  const snapshotDir = `/home/alice/.cairn/hot-update/snapshots/${SNAPSHOT}`;
  assert.deepEqual(mutationEffects(harness), [
    `fs:mkdir:${snapshotDir}`,
    `fs:copyFile:${snapshotDir}/state.json`,
    `fs:writeFile:${snapshotDir}/meta.json`,
    `fs:rm:/home/alice/cairn-runner.hot-new`,
    'exec:cp:/tmp/cairn-hot-test/runner-staged->/home/alice/cairn-runner.hot-new',
    `fs:rename:${snapshotDir}/runner`,
    'fs:writeFile:/home/alice/.cairn/hot-update/last-snapshot',
    'fs:rename:/home/alice/cairn-runner',
    'exec:systemctl:--user restart cairn-daemon',
  ]);
  const meta = JSON.parse(harness.fs.readFileSync(`${snapshotDir}/meta.json`, 'utf8'));
  assert.equal(meta.previousVersion, '0.1.1271');
  assert.equal(meta.version, STAMP);
  assert.equal(meta.installDirPresent, true);
  assert.equal(api.requests[0].authorization, `Bearer ${TOKEN}`);
});

for (const target of ['tw-dev', 'macmini']) {
  test(`${target} install keeps only the snapshot it just made and leaves unrelated entries`, async () => {
    const harness = makeHarness({ target });
    const snapshotsDir = posix.join(TARGET_PATHS[target].cairnHome, 'hot-update', 'snapshots');
    for (const day of ['01', '02', '03', '04']) {
      seedSnapshot(harness, target, `202612${day}T000000000Z`, { pointer: false });
    }
    harness.fs.mkdirSync(posix.join(snapshotsDir, 'notes'), { recursive: true });
    const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
    try {
      const result = await runHotUpdate(baseOpts(target, api.url), hotDeps(harness));
      assert.equal(result.ok, true);
    } finally {
      await api.close();
    }
    assert.deepEqual(harness.fs.readdirSync(snapshotsDir).sort(), [SNAPSHOT, 'notes']);
  });
}

test('cross-staging refuses a stage-runner that ignores PLATFORM before install or target mutation', async () => {
  const harness = makeHarness({
    target: 'macmini',
    stageRunnerScript: 'const platform = process.platform;\n',
  });
  const originalContents = harness.fs.readFileSync(
    '/Users/alice/.cairn-runner/dist/cli.mjs',
    'utf8',
  );

  await assert.rejects(
    runHotUpdate(baseOpts('macmini', 'http://127.0.0.1:9'), hotDeps(harness)),
    new RegExp(
      `stage-runner\\.mjs at ${SHA} ignores PLATFORM; cannot cross-stage for darwin/arm64`,
    ),
  );
  assert.equal(
    harness.effects.filter((effect) => effect.type === 'exec' && effect.cmd === 'pnpm').length,
    0,
  );
  assert.deepEqual(mutationEffects(harness), []);
  assert.equal(harness.fs.existsSync('/Users/alice/.cairn-runner.hot-new'), false);
  assert.equal(
    harness.fs.readFileSync('/Users/alice/.cairn-runner/dist/cli.mjs', 'utf8'),
    originalContents,
  );
});

test('same-platform builds skip the cross-staging PLATFORM script check', async () => {
  const harness = makeHarness({
    target: 'tw-dev',
    stageRunnerScript: 'const platform = process.platform;\n',
  });
  const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
  try {
    const result = await runHotUpdate(baseOpts('tw-dev', api.url), hotDeps(harness));
    assert.equal(result.ok, true);
  } finally {
    await api.close();
  }
});

test('macmini install uses the real install dir, an rsync seeded from the live install, and launchctl kickstart in order', async () => {
  const harness = makeHarness({ target: 'macmini' });
  const api = await startApiStub({
    machineName: 'macmini.local',
    machineForPoll: machineForHarness(harness),
  });
  try {
    const result = await runHotUpdate(baseOpts('macmini', api.url), hotDeps(harness));
    assert.equal(result.ok, true);
    const stageEffect = harness.effects.find(
      (effect) =>
        effect.cmd === 'node' && effect.args.includes('scripts/ops/release/stage-runner.mjs'),
    );
    const rsyncEffect = harness.effects.find((effect) => effect.cmd === 'rsync');
    assert.equal(stageEffect?.env?.PLATFORM, 'darwin');
    assert.equal(stageEffect?.env?.ARCH, 'arm64');
    assert.ok(rsyncEffect?.args.includes('--delete'), rsyncEffect?.args.join(' '));
    assert.equal(rsyncEffect?.args.at(-1), 'macmini:/Users/alice/.cairn-runner.hot-new/');
  } finally {
    await api.close();
  }

  const snapshotDir = `/Users/alice/.cairn/hot-update/snapshots/${SNAPSHOT}`;
  assert.deepEqual(mutationEffects(harness), [
    `ssh:mkdir:${snapshotDir}`,
    `ssh:cp:/Users/alice/.cairn/self-update/state.json->${snapshotDir}/state.json`,
    `ssh:write:${snapshotDir}/meta.json`,
    'ssh:rm:/Users/alice/.cairn-runner.hot-new',
    'ssh:seed:/Users/alice/.cairn-runner->/Users/alice/.cairn-runner.hot-new',
    'exec:rsync',
    'ssh:atomic-swap',
    'ssh:probe-runner-lock',
    'ssh:launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon',
    'ssh:probe-runner-lock',
  ]);
  const swapEffects = harness.effects.filter(
    (effect) =>
      effect.type === 'exec' &&
      effect.cmd === 'ssh' &&
      sshRemoteScript(effect.args).startsWith('set -e;'),
  );
  assert.equal(swapEffects.length, 1);
  const swapScript = sshRemoteScript(swapEffects[0].args);
  const backupMove = `mv '/Users/alice/.cairn-runner' '${snapshotDir}/runner'`;
  const pointerWrite = `printf '%s\\n' '${SNAPSHOT}' > '/Users/alice/.cairn/hot-update/last-snapshot'`;
  const activateMove = `mv '/Users/alice/.cairn-runner.hot-new' '/Users/alice/.cairn-runner'`;
  const restoreMove = `if mv '${snapshotDir}/runner' '/Users/alice/.cairn-runner'; then exit 42; else exit 1; fi`;
  assert.ok(
    swapScript.includes(
      `${backupMove}; ${pointerWrite} || { ${restoreMove}; }; ${activateMove} || { ${restoreMove}; }`,
    ),
    swapScript,
  );
});

test('a connection dropped during the macmini transfer is retried and the update still lands', async () => {
  const harness = makeHarness({ target: 'macmini', rsyncDrops: 1 });
  const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
  try {
    const result = await runHotUpdate(baseOpts('macmini', api.url), hotDeps(harness));
    assert.equal(result.ok, true);
  } finally {
    await api.close();
  }
  assert.equal(harness.effects.filter((effect) => effect.cmd === 'rsync').length, 2);
});

test('every remote script reaches the host through /bin/sh -c so a fish login shell runs it', async () => {
  const harness = makeHarness({ target: 'macmini' });
  const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
  try {
    const result = await runHotUpdate(baseOpts('macmini', api.url), hotDeps(harness));
    assert.equal(result.ok, true);
  } finally {
    await api.close();
  }

  const sshEffects = harness.effects.filter(
    (effect) => effect.type === 'exec' && effect.cmd === 'ssh',
  );
  assert.ok(sshEffects.length > 0);
  for (const effect of sshEffects) {
    const remote = effect.args.slice(1).join(' ');
    assert.ok(remote.startsWith(SSH_SH_PREFIX), remote);
  }
});

test('macmini install waits for the old runner lock handoff and kickstarts once without -k', async () => {
  const harness = makeHarness({ target: 'macmini', macOldChildHoldsLockForProbes: 3 });
  const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
  try {
    const result = await runHotUpdate(baseOpts('macmini', api.url), hotDeps(harness));
    assert.equal(result.ok, true);
  } finally {
    await api.close();
  }

  const killRestart = 'launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon';
  const plainRestart = 'launchctl kickstart gui/$(id -u)/com.xiechimon.cairn-daemon';
  const sshScripts = harness.effects
    .filter((effect) => effect.type === 'exec' && effect.cmd === 'ssh')
    .map((effect) => sshRemoteScript(effect.args));
  assert.equal(sshScripts.filter((script) => script === killRestart).length, 1);
  assert.equal(sshScripts.filter((script) => script === plainRestart).length, 1);
  assert.equal(harness.macProbeCount(), 6);
  assert.equal(harness.macLock()?.exe, `${harness.paths.installDir}/bin/cairn`);

  const labels = mutationEffects(harness);
  const killIndex = labels.indexOf(`ssh:${killRestart}`);
  const plainIndex = labels.indexOf(`ssh:${plainRestart}`);
  assert.ok(killIndex >= 0, labels.join('\n'));
  assert.ok(plainIndex > killIndex, labels.join('\n'));
  assert.ok(labels.lastIndexOf('ssh:probe-runner-lock') > plainIndex, labels.join('\n'));
  for (const script of sshScripts) {
    assert.equal(script.replaceAll('kill -0', '').includes('kill '), false, script);
  }
});

test('macmini re-kickstarts when a same-path old child dies while the job is stopped', async () => {
  const harness = makeHarness({ target: 'macmini', macOldChildHoldsLockForProbes: 2 });
  const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
  try {
    const result = await runHotUpdate(baseOpts('macmini', api.url), hotDeps(harness));
    assert.equal(result.ok, true);
  } finally {
    await api.close();
  }

  assert.equal(harness.macKickstartKillCount(), 1);
  assert.equal(harness.macKickstartPlainCount(), 1);
  assert.equal(harness.macProbeCount(), 5);
  assert.notEqual(harness.macLock()?.pid, 7101);
  assert.equal(harness.macLock()?.exe, `${harness.paths.installDir}/bin/cairn`);
});

test('macmini handoff timeout enters rollback and the rollback restart uses the same handoff', async () => {
  const harness = makeHarness({ target: 'macmini', macOldChildHoldsLockForProbes: 7 });
  const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
  let result;
  try {
    result = await runHotUpdate(
      baseOpts('macmini', api.url),
      hotDeps(harness, { runnerHandoffTimeoutMs: 4 }),
    );
  } finally {
    await api.close();
  }

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.rollback?.ok, true);
  assert.match(result.error, /Timed out waiting for runner\.lock handoff/);
  assert.equal(harness.macKickstartKillCount(), 2);
  assert.equal(harness.macKickstartPlainCount(), 1);
  assert.ok(
    mutationEffects(harness).some((label) => label.includes('.hot-failed-')),
    mutationEffects(harness).join('\n'),
  );
});

test('macmini handoff does not kickstart again after the bounded wait expires', async () => {
  const harness = makeHarness({ target: 'macmini', macOldChildHoldsLockForProbes: 3 });
  const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
  let result;
  try {
    result = await runHotUpdate(
      baseOpts('macmini', api.url),
      hotDeps(harness, { pollIntervalMs: 50_000 }),
    );
  } finally {
    await api.close();
  }

  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.rollback?.ok, true);
  assert.match(result.error, /Timed out waiting for runner\.lock handoff/);
  assert.equal(harness.macKickstartPlainCount(), 0);
});

test('macmini swap activation failure self-restores through the single remote command', async () => {
  const harness = makeHarness({ target: 'macmini', skipLocalCopy: true });
  const originalContents = harness.fs.readFileSync(
    '/Users/alice/.cairn-runner/dist/cli.mjs',
    'utf8',
  );

  const result = await runHotUpdate(baseOpts('macmini', 'http://127.0.0.1:9'), hotDeps(harness));
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.exitCode, 1);
  assert.equal(
    harness.fs.readFileSync('/Users/alice/.cairn-runner/dist/cli.mjs', 'utf8'),
    originalContents,
  );
  assert.equal(harness.fs.existsSync(`/Users/alice/.cairn-runner.hot-failed-${SNAPSHOT}`), false);
  const swapEffects = harness.effects.filter(
    (effect) =>
      effect.type === 'exec' &&
      effect.cmd === 'ssh' &&
      sshRemoteScript(effect.args).startsWith('set -e;'),
  );
  assert.equal(swapEffects.length, 1);
});

test('macmini backup-move failure does not overwrite the snapshot pointer', async () => {
  const harness = makeHarness({ target: 'macmini' });
  const originalContents = harness.fs.readFileSync(
    '/Users/alice/.cairn-runner/dist/cli.mjs',
    'utf8',
  );
  const pointerPath = '/Users/alice/.cairn/hot-update/last-snapshot';
  harness.fs.mkdirSync('/Users/alice/.cairn/hot-update', { recursive: true });
  harness.fs.writeFileSync(pointerPath, 'sentinel-snapshot\n');
  harness.effects.length = 0;
  const renameSync = harness.fs.renameSync.bind(harness.fs);
  const runnerBackup = posix.join(
    harness.paths.cairnHome,
    'hot-update',
    'snapshots',
    SNAPSHOT,
    'runner',
  );
  harness.fs.renameSync = (source, destination) => {
    if (source === harness.paths.installDir && destination === runnerBackup) {
      throw new Error('cannot move old install aside');
    }
    return renameSync(source, destination);
  };

  const result = await runHotUpdate(baseOpts('macmini', 'http://127.0.0.1:9'), hotDeps(harness));
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, false);
  assert.equal(result.exitCode, 1);
  assert.equal(
    harness.fs.readFileSync('/Users/alice/.cairn-runner/dist/cli.mjs', 'utf8'),
    originalContents,
  );
  assert.equal(harness.fs.readFileSync(pointerPath, 'utf8'), 'sentinel-snapshot\n');
  assert.equal(
    harness.effects.filter(
      (effect) =>
        effect.type === 'exec' &&
        effect.cmd === 'ssh' &&
        sshRemoteScript(effect.args).startsWith('set -e;'),
    ).length,
    1,
  );
});

test('tw-dev rollback moves the hot install aside, restores snapshot runner and state, restarts, and waits for fresh presence', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  const snapshotDir = seedSnapshot(harness, 'tw-dev');
  const api = await startApiStub({
    machineName: 'tw-dev',
    machineForPoll: machineForHarness(harness),
  });
  try {
    const result = await runHotUpdate(
      baseOpts('tw-dev', api.url, { rollback: true, sha: undefined }),
      hotDeps(harness),
    );
    assert.equal(result.ok, true);
    assert.equal(result.rollback, true);
  } finally {
    await api.close();
  }

  const failedDir = `/home/alice/cairn-runner.hot-failed-${SNAPSHOT}`;
  assert.deepEqual(mutationEffects(harness), [
    `fs:rename:${failedDir}`,
    'fs:rename:/home/alice/cairn-runner',
    'fs:copyFile:/home/alice/.cairn/self-update/state.json',
    'exec:systemctl:--user restart cairn-daemon',
    'fs:rm:/home/alice/.cairn/hot-update/last-snapshot',
  ]);
  const restore = harness.effects.find(
    (effect) => effect.op === 'rename' && effect.source === `${snapshotDir}/runner`,
  );
  assert.equal(restore?.path, '/home/alice/cairn-runner');
  assert.equal(harness.fs.existsSync(posix.join(snapshotDir, 'runner')), false);
  assert.equal(
    harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8'),
    runnerCliFixture({ protocolVersion: CURRENT_PROTOCOL_WINDOW.min }),
  );
});

test('macmini rollback uses ssh moves, restores state, and restarts through launchctl', async () => {
  const harness = makeHarness({ target: 'macmini' });
  seedSnapshot(harness, 'macmini');
  const api = await startApiStub({
    machineName: 'macmini.local',
    machineForPoll: machineForHarness(harness),
  });
  try {
    const result = await runHotUpdate(
      baseOpts('macmini', api.url, { rollback: true, sha: undefined }),
      hotDeps(harness),
    );
    assert.equal(result.ok, true);
  } finally {
    await api.close();
  }

  const failedDir = `/Users/alice/.cairn-runner.hot-failed-${SNAPSHOT}`;
  assert.deepEqual(mutationEffects(harness), [
    `ssh:mv:/Users/alice/.cairn-runner->${failedDir}`,
    'ssh:mv:/Users/alice/.cairn/hot-update/snapshots/20261210T123456789Z/runner->/Users/alice/.cairn-runner',
    'ssh:cp:/Users/alice/.cairn/hot-update/snapshots/20261210T123456789Z/state.json->/Users/alice/.cairn/self-update/state.json',
    'ssh:probe-runner-lock',
    'ssh:launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon',
    'ssh:probe-runner-lock',
    'ssh:rm:/Users/alice/.cairn/hot-update/last-snapshot',
  ]);
});

test('macmini rollback accepts a restored runner launched from the self-update versions dir', async () => {
  const restoredRunnerExe = posix.join(
    TARGET_PATHS.macmini.cairnHome,
    'self-update',
    'versions',
    '0.1.1271',
    'dist',
    'cli.mjs',
  );
  const harness = makeHarness({ target: 'macmini', macNewRunnerExe: restoredRunnerExe });
  seedSnapshot(harness, 'macmini');
  const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
  let result;
  try {
    result = await runHotUpdate(
      baseOpts('macmini', api.url, { rollback: true, sha: undefined }),
      hotDeps(harness, { runnerHandoffTimeoutMs: 10 }),
    );
  } finally {
    await api.close();
  }

  assert.equal(result.ok, true);
  assert.equal(harness.macLock()?.exe, restoredRunnerExe);
  assert.equal(harness.macKickstartPlainCount(), 0);
});

test('rollback refuses a snapshot whose runner backup is missing before touching the install', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  const snapshotDir = seedSnapshot(harness, 'tw-dev');
  harness.fs.rmSync(posix.join(snapshotDir, 'runner'), { recursive: true, force: true });
  harness.effects.length = 0;
  const originalContents = harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8');

  const expectedMessage = `Hot-update snapshot runner is missing at ${posix.join(snapshotDir, 'runner')}`;
  await assert.rejects(
    runHotUpdate(
      baseOpts('tw-dev', 'http://127.0.0.1:9', { rollback: true, sha: undefined }),
      hotDeps(harness),
    ),
    (error) => {
      assert.equal(error.message, expectedMessage);
      return true;
    },
  );
  assert.deepEqual(mutationEffects(harness), []);
  assert.equal(harness.fs.existsSync('/home/alice/cairn-runner'), true);
  assert.equal(
    harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8'),
    originalContents,
  );
});

test('rollback refuses a snapshot whose state backup is missing before any mutation', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  const snapshotDir = seedSnapshot(harness, 'tw-dev');
  harness.fs.rmSync(posix.join(snapshotDir, 'state.json'), { recursive: true, force: true });
  harness.effects.length = 0;
  const originalContents = harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8');

  await assert.rejects(
    runHotUpdate(
      baseOpts('tw-dev', 'http://127.0.0.1:9', { rollback: true, sha: undefined }),
      hotDeps(harness),
    ),
    /state\.json/,
  );
  assert.deepEqual(mutationEffects(harness), []);
  assert.equal(harness.fs.existsSync(`/home/alice/cairn-runner.hot-failed-${SNAPSHOT}`), false);
  assert.equal(harness.fs.existsSync(posix.join(snapshotDir, 'runner')), true);
  assert.equal(
    harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8'),
    originalContents,
  );
});

test('a successful rollback removes the snapshot pointer so a repeated rollback is inert', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  seedSnapshot(harness, 'tw-dev');
  const api = await startApiStub({
    machineForPoll: machineForHarness(harness),
  });
  try {
    const first = await runHotUpdate(
      baseOpts('tw-dev', api.url, { rollback: true, sha: undefined }),
      hotDeps(harness),
    );
    assert.equal(first.ok, true);
    assert.equal(harness.fs.existsSync('/home/alice/.cairn/hot-update/last-snapshot'), false);

    harness.effects.length = 0;
    await assert.rejects(
      runHotUpdate(
        baseOpts('tw-dev', api.url, { rollback: true, sha: undefined }),
        hotDeps(harness),
      ),
      /No hot-update snapshot pointer/,
    );
    assert.deepEqual(harness.effects, []);
  } finally {
    await api.close();
  }
});

test('failure moving the old install aside does not move it through an automatic rollback', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  const originalContents = harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8');
  const pointerPath = '/home/alice/.cairn/hot-update/last-snapshot';
  harness.fs.mkdirSync('/home/alice/.cairn/hot-update', { recursive: true });
  harness.fs.writeFileSync(pointerPath, 'sentinel-snapshot\n');
  harness.effects.length = 0;
  const renameSync = harness.fs.renameSync.bind(harness.fs);
  const runnerBackup = posix.join(
    harness.paths.cairnHome,
    'hot-update',
    'snapshots',
    SNAPSHOT,
    'runner',
  );
  harness.fs.renameSync = (source, destination) => {
    if (source === harness.paths.installDir && destination === runnerBackup) {
      throw new Error('cannot move old install aside');
    }
    return renameSync(source, destination);
  };

  const result = await runHotUpdate(baseOpts('tw-dev', 'http://127.0.0.1:9'), hotDeps(harness));
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, false);
  assert.equal(result.exitCode, 1);
  assert.equal(
    harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8'),
    originalContents,
  );
  assert.equal(harness.fs.existsSync(`/home/alice/cairn-runner.hot-failed-${SNAPSHOT}`), false);
  assert.equal(harness.fs.readFileSync(pointerPath, 'utf8'), 'sentinel-snapshot\n');
});

test('rollback of a snapshot without a previous install moves the hot install aside without restoring a runner', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  const snapshotDir = seedSnapshot(harness, 'tw-dev');
  const metaPath = posix.join(snapshotDir, 'meta.json');
  const meta = JSON.parse(harness.fs.readFileSync(metaPath, 'utf8'));
  meta.installDirPresent = false;
  meta.previousVersion = null;
  harness.fs.writeFileSync(metaPath, `${JSON.stringify(meta)}\n`);
  harness.fs.rmSync(posix.join(snapshotDir, 'runner'), { recursive: true, force: true });
  harness.effects.length = 0;
  const api = await startApiStub({
    machineName: 'tw-dev',
    machineForPoll: machineForHarness(harness),
  });
  try {
    const result = await runHotUpdate(
      baseOpts('tw-dev', api.url, { rollback: true, sha: undefined }),
      hotDeps(harness),
    );
    assert.equal(result.ok, true);
  } finally {
    await api.close();
  }
  assert.equal(harness.fs.existsSync('/home/alice/cairn-runner'), false);
  assert.equal(harness.fs.existsSync(`/home/alice/cairn-runner.hot-failed-${SNAPSHOT}`), true);
  assert.equal(
    harness.effects.some(
      (effect) =>
        effect.op === 'rename' &&
        typeof effect.source === 'string' &&
        effect.source.endsWith('/runner'),
    ),
    false,
  );
});

for (const target of ['tw-dev', 'macmini']) {
  test(`manual rollback falls back to the newest snapshot inside the protocol window (${target})`, async () => {
    const harness = makeHarness({ target });
    const oldestInWindow = seedSnapshot(harness, target, '20261208T123456789Z', {
      pointer: false,
    });
    const newestInWindow = seedSnapshot(harness, target, '20261209T123456789Z', {
      pointer: false,
    });
    const newerOutsideWindow = seedSnapshot(harness, target, '20261210T123456788Z', {
      protocolVersion: null,
      pointer: false,
    });
    const pointerSnapshot = seedSnapshot(harness, target, SNAPSHOT, { protocolVersion: null });
    const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
    let result;
    try {
      result = await runHotUpdate(
        baseOpts(target, api.url, { rollback: true, sha: undefined }),
        hotDeps(harness),
      );
    } finally {
      await api.close();
    }

    assert.equal(result.ok, true);
    assert.equal(harness.fs.existsSync(posix.join(newestInWindow, 'runner')), false);
    assert.equal(harness.fs.existsSync(posix.join(oldestInWindow, 'runner')), true);
    assert.equal(harness.fs.existsSync(posix.join(newerOutsideWindow, 'runner')), true);
    assert.equal(harness.fs.existsSync(posix.join(pointerSnapshot, 'runner')), true);
    if (target === 'macmini') {
      assert.ok(
        harness.effects.some(
          (effect) =>
            effect.type === 'exec' &&
            effect.cmd === 'ssh' &&
            sshRemoteScript(effect.args).startsWith('ls -1 '),
        ),
      );
    }
  });
}

test('manual rollback refuses before mutation when no snapshot runner is inside the protocol window', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  seedSnapshot(harness, 'tw-dev', '20261209T123456789Z', {
    protocolVersion: null,
    pointer: false,
  });
  seedSnapshot(harness, 'tw-dev', SNAPSHOT, { protocolVersion: null });
  const expected =
    `Refusing rollback: snapshot ${SNAPSHOT} runner protocol 0 is outside the current window ` +
    `[${CURRENT_PROTOCOL_WINDOW.min},${CURRENT_PROTOCOL_WINDOW.max}] (version 0.1.1271); ` +
    'no snapshot inside the window exists';

  await assert.rejects(
    runHotUpdate(
      baseOpts('tw-dev', 'http://127.0.0.1:9', { rollback: true, sha: undefined }),
      hotDeps(harness),
    ),
    (error) => {
      assert.equal(error.message, expected);
      return true;
    },
  );
  assert.deepEqual(mutationEffects(harness), []);
  assert.equal(harness.fs.existsSync('/home/alice/cairn-runner'), true);
  assert.equal(harness.fs.existsSync(`/home/alice/cairn-runner.hot-failed-${SNAPSHOT}`), false);
});

test('rollback dry-run produces a plan and performs no mutating effect', async () => {
  const harness = makeHarness({ target: 'macmini' });
  const result = await runHotUpdate(
    baseOpts('macmini', 'http://127.0.0.1:9', {
      rollback: true,
      sha: undefined,
      dryRun: true,
    }),
    hotDeps(harness),
  );
  assert.equal(result.ok, true);
  assert.equal(result.dryRun, true);
  assert.equal(result.rollback, true);
  assert.equal(result.installDir, '/Users/alice/.cairn-runner');
  assert.deepEqual(result.restartCommand, [
    'ssh',
    'macmini',
    'launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon',
  ]);
  assert.equal(result.readiness.restartedAt, '<captured immediately after restart returns>');
  assert.equal(
    result.readiness.condition,
    "online === true && lastSeenAt >= restartedAt && (typeof snapshotMeta.previousVersion !== 'string' || capabilities.runnerReleaseVersion === snapshotMeta.previousVersion)",
  );
  assert.equal(result.readiness.protocolWindow, null);
  assert.deepEqual(harness.effects, []);
});

test('explicit rollback restores files but returns exit code 1 when presence stays stale', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  seedSnapshot(harness, 'tw-dev');
  const api = await startApiStub({
    machineName: 'tw-dev',
    machineForPoll: () => ({
      id: 'machine-1',
      name: 'tw-dev',
      online: true,
      lastSeenAt: FIXED_NOW - 60_000,
      capabilities: { runnerReleaseVersion: '0.1.1271' },
    }),
  });
  let result;
  try {
    result = await runHotUpdate(
      baseOpts('tw-dev', api.url, { rollback: true, sha: undefined }),
      hotDeps(harness),
    );
  } finally {
    await api.close();
  }
  assert.equal(result.ok, false);
  assert.equal(result.rollback, true);
  assert.equal(result.rolledBack, true);
  assert.equal(result.exitCode, 1);
  assert.match(result.error, /Timed out waiting/);
  assert.equal(
    harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8'),
    runnerCliFixture({ protocolVersion: CURRENT_PROTOCOL_WINDOW.min }),
  );
});

test('readiness judges the most recently seen machine when the name is duplicated', async () => {
  const api = await startApiStub({
    machineForPoll: () => [
      {
        id: 'stale',
        name: 'tw-dev',
        online: true,
        lastSeenAt: 500,
        capabilities: { runnerReleaseVersion: '0.1.1271', runnerProtocolVersion: 0 },
      },
      {
        id: 'fresh',
        name: 'tw-dev',
        online: true,
        lastSeenAt: 2_000,
        capabilities: installCapabilities(),
      },
    ],
  });
  let now = 0;
  try {
    const machine = await waitForRunnerReady(
      {
        serverUrl: api.url,
        token: TOKEN,
        machineName: 'tw-dev',
        restartedAt: 1_000,
        timeoutSec: 1,
        expectedVersion: STAMP,
        protocolWindow: CURRENT_PROTOCOL_WINDOW,
      },
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        pollIntervalMs: 500,
      },
    );
    assert.equal(machine.id, 'fresh');
  } finally {
    await api.close();
  }
});

test('readiness waits for online plus lastSeenAt at restartedAt and sends the bearer token', async () => {
  const api = await startApiStub({
    machineForPoll: (poll) =>
      poll === 1
        ? {
            id: 'm',
            name: 'tw-dev',
            online: false,
            lastSeenAt: 1_500,
            capabilities: installCapabilities(),
          }
        : poll === 2
          ? {
              id: 'm',
              name: 'tw-dev',
              online: true,
              lastSeenAt: 500,
              capabilities: installCapabilities(),
            }
          : {
              id: 'm',
              name: 'tw-dev',
              online: true,
              lastSeenAt: 1_000,
              capabilities: installCapabilities(),
            },
  });
  let now = 0;
  try {
    const machine = await waitForRunnerReady(
      {
        serverUrl: api.url,
        token: TOKEN,
        machineName: 'tw-dev',
        restartedAt: 1_000,
        timeoutSec: 10,
        expectedVersion: STAMP,
        protocolWindow: CURRENT_PROTOCOL_WINDOW,
      },
      {
        now: () => now,
        sleep: async (ms) => {
          now += ms;
        },
        pollIntervalMs: 1,
      },
    );
    assert.equal(machine.id, 'm');
    assert.equal(api.requests.filter((request) => request.url?.endsWith('/machines')).length, 3);
    assert.ok(api.requests.every((request) => request.authorization === `Bearer ${TOKEN}`));
  } finally {
    await api.close();
  }
});

test('readiness times out while lastSeenAt remains older than restartedAt', async () => {
  const api = await startApiStub({
    machineForPoll: () => ({
      id: 'm',
      name: 'tw-dev',
      online: true,
      lastSeenAt: 999,
      capabilities: installCapabilities(),
    }),
  });
  let now = 0;
  try {
    await assert.rejects(
      waitForRunnerReady(
        {
          serverUrl: api.url,
          token: TOKEN,
          machineName: 'tw-dev',
          restartedAt: 1_000,
          timeoutSec: 1,
          expectedVersion: STAMP,
          protocolWindow: CURRENT_PROTOCOL_WINDOW,
        },
        {
          now: () => now,
          sleep: async (ms) => {
            now += ms;
          },
          pollIntervalMs: 500,
        },
      ),
      /online=true lastSeenAt=999/,
    );
  } finally {
    await api.close();
  }
});

test('install readiness rejects a fresh online machine missing runnerReleaseVersion and rolls back', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  const api = await startApiStub({
    machineForPoll: () => ({
      id: 'machine-1',
      name: 'tw-dev',
      online: true,
      lastSeenAt: harness.runnerLastSeenAt(),
      capabilities:
        harness.restartCount() >= 2
          ? { runnerReleaseVersion: '0.1.1271', runnerProtocolVersion: 0 }
          : { runnerProtocolVersion: CURRENT_PROTOCOL_WINDOW.min },
    }),
  });
  let result;
  try {
    result = await runHotUpdate(
      baseOpts('tw-dev', api.url, { readyTimeoutSec: 0.01 }),
      hotDeps(harness),
    );
  } finally {
    await api.close();
  }
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.rollback?.ok, true);
  assert.match(result.error, /version=missing/);
  assert.match(result.error, /failing=version/);
  assert.match(
    result.error,
    new RegExp(`window=\\[${CURRENT_PROTOCOL_WINDOW.min},${CURRENT_PROTOCOL_WINDOW.max}\\]`),
  );
  assert.equal(
    harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8'),
    'var DAEMON_BUILD_RELEASE_VERSION = "0.1.1271";\n',
  );
});

test('install readiness rejects missing or zero protocol and protocol above the window', async () => {
  for (const protocolVersion of [undefined, 0, CURRENT_PROTOCOL_WINDOW.max + 1]) {
    const api = await startApiStub({
      machineForPoll: () => ({
        id: 'm',
        name: 'tw-dev',
        online: true,
        lastSeenAt: 1_000,
        capabilities:
          protocolVersion === undefined
            ? { runnerReleaseVersion: STAMP }
            : installCapabilities(protocolVersion),
      }),
    });
    let now = 0;
    try {
      await assert.rejects(
        waitForRunnerReady(
          {
            serverUrl: api.url,
            token: TOKEN,
            machineName: 'tw-dev',
            restartedAt: 1_000,
            timeoutSec: 1,
            expectedVersion: STAMP,
            protocolWindow: CURRENT_PROTOCOL_WINDOW,
          },
          {
            now: () => now,
            sleep: async (ms) => {
              now += ms;
            },
            pollIntervalMs: 500,
          },
        ),
        new RegExp(
          `protocol=${protocolVersion ?? 0}.*window=\\[${CURRENT_PROTOCOL_WINDOW.min},${CURRENT_PROTOCOL_WINDOW.max}\\]`,
        ),
      );
    } finally {
      await api.close();
    }
  }
});

test('install readiness accepts the stamped version with protocol inside the window', async () => {
  const protocols = [...new Set([CURRENT_PROTOCOL_WINDOW.min, CURRENT_PROTOCOL_WINDOW.max])];
  for (const protocolVersion of protocols) {
    const api = await startApiStub({
      machineForPoll: () => ({
        id: 'm',
        name: 'tw-dev',
        online: true,
        lastSeenAt: 1_000,
        capabilities: installCapabilities(protocolVersion),
      }),
    });
    try {
      const machine = await waitForRunnerReady(
        {
          serverUrl: api.url,
          token: TOKEN,
          machineName: 'tw-dev',
          restartedAt: 1_000,
          timeoutSec: 1,
          expectedVersion: STAMP,
          protocolWindow: CURRENT_PROTOCOL_WINDOW,
        },
        { pollIntervalMs: 1 },
      );
      assert.equal(machine.id, 'm');
    } finally {
      await api.close();
    }
  }
});

test('install readiness reads the protocol window from deps repoRoot', async () => {
  const tempRepoRoot = realMkdtempSync(posix.join(tmpdir(), 'hot-update-repo-'));
  try {
    const recordsDir = posix.join(tempRepoRoot, 'packages/shared/src/records');
    realMkdirSync(recordsDir, { recursive: true });
    realWriteFileSync(
      posix.join(recordsDir, 'machine-capabilities.ts'),
      'export const RUNNER_PROTOCOL_VERSION = 4;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 3;\n',
    );
    const harness = makeHarness({ target: 'tw-dev', stagedProtocolVersion: 2 });
    harness.fs.mkdirSync(posix.dirname(machineCapabilitiesPath(tempRepoRoot)), { recursive: true });
    harness.fs.writeFileSync(
      machineCapabilitiesPath(tempRepoRoot),
      'export const RUNNER_PROTOCOL_VERSION = 4;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 3;\n',
    );
    harness.effects.length = 0;
    const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
    let result;
    try {
      result = await runHotUpdate(
        baseOpts('tw-dev', api.url, { readyTimeoutSec: 0.01 }),
        hotDeps(harness, { repoRoot: tempRepoRoot }),
      );
    } finally {
      await api.close();
    }
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, true);
    assert.match(result.error, /protocol=2/);
    assert.match(result.error, /window=\[3,4\]/);
  } finally {
    realRmSync(tempRepoRoot, { recursive: true, force: true });
  }
});

test('install readiness reads the protocol window from runner-protocol.ts when re-exported', async () => {
  const tempRepoRoot = realMkdtempSync(posix.join(tmpdir(), 'hot-update-repo-'));
  try {
    const recordsDir = posix.join(tempRepoRoot, 'packages/shared/src/records');
    realMkdirSync(recordsDir, { recursive: true });
    realWriteFileSync(
      posix.join(recordsDir, 'runner-protocol.ts'),
      'export const RUNNER_PROTOCOL_VERSION = 6;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 5;\n',
    );
    realWriteFileSync(
      posix.join(recordsDir, 'machine-capabilities.ts'),
      "export { MIN_SUPPORTED_RUNNER_PROTOCOL, RUNNER_PROTOCOL_VERSION } from './runner-protocol.js';\n",
    );
    const harness = makeHarness({ target: 'tw-dev', stagedProtocolVersion: 4 });
    harness.fs.mkdirSync(recordsDir, { recursive: true });
    harness.fs.writeFileSync(
      runnerProtocolPath(tempRepoRoot),
      'export const RUNNER_PROTOCOL_VERSION = 6;\nexport const MIN_SUPPORTED_RUNNER_PROTOCOL = 5;\n',
    );
    harness.fs.writeFileSync(
      machineCapabilitiesPath(tempRepoRoot),
      "export { MIN_SUPPORTED_RUNNER_PROTOCOL, RUNNER_PROTOCOL_VERSION } from './runner-protocol.js';\n",
    );
    harness.effects.length = 0;
    const api = await startApiStub({ machineForPoll: machineForHarness(harness) });
    let result;
    try {
      result = await runHotUpdate(
        baseOpts('tw-dev', api.url, { readyTimeoutSec: 0.01 }),
        hotDeps(harness, { repoRoot: tempRepoRoot }),
      );
    } finally {
      await api.close();
    }
    assert.equal(result.ok, false);
    assert.equal(result.rolledBack, true);
    assert.match(result.error, /protocol=4/);
    assert.match(result.error, /window=\[5,6\]/);
  } finally {
    realRmSync(tempRepoRoot, { recursive: true, force: true });
  }
});

test('rollback readiness accepts previousVersion with protocol zero', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  seedSnapshot(harness, 'tw-dev');
  const machineForPoll = machineForHarness(harness);
  let reportedMachine;
  const api = await startApiStub({
    machineForPoll: (poll) => {
      reportedMachine = machineForPoll(poll);
      return reportedMachine;
    },
  });
  let result;
  try {
    result = await runHotUpdate(
      baseOpts('tw-dev', api.url, { rollback: true, sha: undefined }),
      hotDeps(harness),
    );
  } finally {
    await api.close();
  }
  assert.equal(result.ok, true);
  assert.equal(reportedMachine?.capabilities?.runnerReleaseVersion, '0.1.1271');
  assert.equal(reportedMachine?.capabilities?.runnerProtocolVersion, 0);
});

test('rollback readiness rejects a runner whose version does not match previousVersion', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  seedSnapshot(harness, 'tw-dev');
  const api = await startApiStub({
    machineForPoll: () => ({
      id: 'machine-1',
      name: 'tw-dev',
      online: true,
      lastSeenAt: harness.runnerLastSeenAt(),
      capabilities: { runnerReleaseVersion: STAMP, runnerProtocolVersion: 0 },
    }),
  });
  let result;
  try {
    result = await runHotUpdate(
      baseOpts('tw-dev', api.url, {
        rollback: true,
        sha: undefined,
        readyTimeoutSec: 0.01,
      }),
      hotDeps(harness),
    );
  } finally {
    await api.close();
  }
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.ok(result.error.includes(`version=${STAMP}`), result.error);
  assert.match(result.error, /failing=version/);
  assert.equal(result.error.includes('protocol='), false);
});

test('install dry-run fails clearly when either runner protocol constant is missing', async () => {
  for (const [missing, source] of [
    ['MIN_SUPPORTED_RUNNER_PROTOCOL', 'export const RUNNER_PROTOCOL_VERSION = 4;\n'],
    ['RUNNER_PROTOCOL_VERSION', 'export const MIN_SUPPORTED_RUNNER_PROTOCOL = 3;\n'],
  ]) {
    const tempRepoRoot = realMkdtempSync(posix.join(tmpdir(), 'hot-update-repo-'));
    try {
      const recordsDir = posix.join(tempRepoRoot, 'packages/shared/src/records');
      realMkdirSync(recordsDir, { recursive: true });
      realWriteFileSync(posix.join(recordsDir, 'machine-capabilities.ts'), source);
      const harness = makeHarness({ target: 'tw-dev' });
      harness.fs.mkdirSync(posix.dirname(machineCapabilitiesPath(tempRepoRoot)), {
        recursive: true,
      });
      harness.fs.writeFileSync(machineCapabilitiesPath(tempRepoRoot), source);
      harness.effects.length = 0;
      await assert.rejects(
        runHotUpdate(
          baseOpts('tw-dev', 'http://127.0.0.1:9', { dryRun: true }),
          hotDeps(harness, { repoRoot: tempRepoRoot }),
        ),
        new RegExp(`Unable to read ${missing}.*expected export const ${missing} = <int>;`),
      );
      assert.deepEqual(
        harness.effects.filter((effect) => effect.type !== 'exec' || effect.cmd !== 'git'),
        [],
      );
    } finally {
      realRmSync(tempRepoRoot, { recursive: true, force: true });
    }
  }
});

test('readiness caps the final poll sleep at the remaining timeout budget', async () => {
  const api = await startApiStub({
    machineForPoll: () => ({
      id: 'm',
      name: 'tw-dev',
      online: false,
      lastSeenAt: 2_000,
      capabilities: installCapabilities(),
    }),
  });
  let now = 0;
  const sleeps = [];
  try {
    await assert.rejects(
      waitForRunnerReady(
        {
          serverUrl: api.url,
          token: TOKEN,
          machineName: 'tw-dev',
          restartedAt: 1_000,
          timeoutSec: 1,
          expectedVersion: STAMP,
          protocolWindow: CURRENT_PROTOCOL_WINDOW,
        },
        {
          now: () => now,
          sleep: async (ms) => {
            sleeps.push(ms);
            now += ms;
          },
          pollIntervalMs: 600,
        },
      ),
      /Timed out waiting/,
    );
  } finally {
    await api.close();
  }
  assert.deepEqual(sleeps, [600, 400]);
  assert.equal(now, 1000);
});

test('install rolls back when the machine is online with a lastSeenAt older than the restart', async () => {
  const harness = makeHarness({ target: 'tw-dev' });
  const api = await startApiStub({
    machineName: 'tw-dev',
    machineForPoll: () => ({
      id: 'machine-1',
      name: 'tw-dev',
      online: true,
      lastSeenAt: FIXED_NOW - 60_000,
      capabilities: installCapabilities(),
    }),
  });
  let result;
  try {
    result = await runHotUpdate(baseOpts('tw-dev', api.url), hotDeps(harness));
  } finally {
    await api.close();
  }
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.exitCode, 1);

  const labels = mutationEffects(harness);
  const failedMove = labels.findIndex((label) => label.includes('.hot-failed-'));
  const restoreMove = labels.findIndex(
    (label, index) => index > failedMove && label === 'fs:rename:/home/alice/cairn-runner',
  );
  const rollbackRestart = labels.lastIndexOf('exec:systemctl:--user restart cairn-daemon');
  assert.ok(failedMove > 0, labels.join('\n'));
  assert.ok(restoreMove > failedMove, labels.join('\n'));
  assert.ok(rollbackRestart > restoreMove, labels.join('\n'));
});

test('a swap failure after the old install is moved aside automatically restores that install', async () => {
  const harness = makeHarness({ target: 'tw-dev', skipLocalCopy: true });
  const api = await startApiStub({
    machineName: 'tw-dev',
    machineForPoll: machineForHarness(harness),
  });
  let result;
  try {
    result = await runHotUpdate(baseOpts('tw-dev', api.url), hotDeps(harness));
  } finally {
    await api.close();
  }
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.exitCode, 1);
  assert.equal(
    harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8'),
    'var DAEMON_BUILD_RELEASE_VERSION = "0.1.1271";\n',
  );
  const runnerBackup = posix.join(
    harness.paths.cairnHome,
    'hot-update',
    'snapshots',
    SNAPSHOT,
    'runner',
  );
  const backupMove = harness.effects.findIndex(
    (effect) =>
      effect.op === 'rename' &&
      effect.source === harness.paths.installDir &&
      effect.path === runnerBackup,
  );
  const firstRestore = harness.effects.findIndex(
    (effect) =>
      effect.op === 'rename' &&
      effect.source === runnerBackup &&
      effect.path === harness.paths.installDir,
  );
  const failedMove = harness.effects.findIndex(
    (effect) => effect.op === 'rename' && effect.path.includes('.hot-failed-'),
  );
  assert.ok(backupMove >= 0);
  assert.ok(firstRestore > backupMove);
  assert.ok(failedMove === -1 || firstRestore < failedMove);
});

test('restart failure automatically rolls back and runs the rollback restart path', async () => {
  const harness = makeHarness({ target: 'tw-dev', restartFailures: 1 });
  const api = await startApiStub({
    machineName: 'tw-dev',
    machineForPoll: machineForHarness(harness),
  });
  let result;
  try {
    result = await runHotUpdate(baseOpts('tw-dev', api.url), hotDeps(harness));
  } finally {
    await api.close();
  }
  assert.equal(result.ok, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.exitCode, 1);
  assert.match(result.error, /restart failed/);
  const restarts = mutationEffects(harness).filter(
    (label) => label === 'exec:systemctl:--user restart cairn-daemon',
  );
  assert.equal(restarts.length, 2);
  assert.ok(
    mutationEffects(harness).some((label) => label.includes('.hot-failed-')),
    mutationEffects(harness).join('\n'),
  );
});

test('build failure still removes the temporary worktree and does not touch the target install', async () => {
  const harness = makeHarness();
  const failingExec = async (cmd, args, opts = {}) => {
    if (cmd === 'pnpm' && args.includes('build')) throw new Error('build exploded');
    return harness.exec(cmd, args, opts);
  };
  await assert.rejects(
    runHotUpdate(baseOpts('tw-dev', 'http://127.0.0.1:9'), hotDeps(harness, { exec: failingExec })),
    /build exploded/,
  );
  assert.ok(
    harness.effects.some(
      (effect) =>
        effect.type === 'exec' &&
        effect.cmd === 'git' &&
        effect.args[0] === 'worktree' &&
        effect.args[1] === 'remove',
    ),
  );
  assert.equal(harness.fs.existsSync('/home/alice/cairn-runner.hot-new'), false);
  assert.equal(
    harness.fs.readFileSync('/home/alice/cairn-runner/dist/cli.mjs', 'utf8'),
    'var DAEMON_BUILD_RELEASE_VERSION = "0.1.1271";\n',
  );
});
