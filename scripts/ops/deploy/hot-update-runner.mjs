#!/usr/bin/env node

// Hot runner installs are stamped above the published self-update feed. The runner has no
// service-neutral env switch to disable self-update; because 0.2.0-hot.<UTC commit time>.g<sha7>
// is newer than the feed's 0.1.1271, syncBaseBinaryOverride clears the old slot at boot and keeps
// this base. The numeric UTC commit-time identifier keeps hot stamps semver-monotonic.
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, posix, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const FEED_LATEST_VERSION = '0.1.1271';
const DEFAULT_SERVER_URL = 'http://127.0.0.1:8787';
const DEFAULT_READY_TIMEOUT_SEC = 180;
const DEFAULT_POLL_INTERVAL_MS = 3_000;
const DEFAULT_RUNNER_HANDOFF_TIMEOUT_MS = 120_000;
const SSH_SWAP_RESTORED_EXIT_CODE = 42;
const RSYNC_ATTEMPTS = 3;

export const TARGETS = Object.freeze({
  'tw-dev': Object.freeze({
    installDir: posix.join(homedir(), 'cairn-runner'),
    cairnHome: posix.join(homedir(), '.cairn'),
    machineName: 'tw-dev',
    platform: 'linux',
    arch: 'x64',
    sshHost: null,
    restartCommand: ['systemctl', '--user', 'restart', 'cairn-daemon'],
  }),
  macmini: Object.freeze({
    installDir: posix.join(process.env.CAIRN_MACMINI_HOME || '/Users/runner', '.cairn-runner'),
    cairnHome: posix.join(process.env.CAIRN_MACMINI_HOME || '/Users/runner', '.cairn'),
    machineName: process.env.CAIRN_MACMINI_NAME || 'macmini.local',
    platform: 'darwin',
    arch: 'arm64',
    sshHost: 'macmini',
    restartCommand: [
      'ssh',
      'macmini',
      'launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon',
    ],
  }),
  macbook: Object.freeze({
    installDir: posix.join(process.env.CAIRN_MACBOOK_HOME || '/Users/runner', '.cairn-runner'),
    cairnHome: posix.join(process.env.CAIRN_MACBOOK_HOME || '/Users/runner', '.cairn'),
    machineName: process.env.CAIRN_MACBOOK_NAME || 'macbook.local',
    platform: 'darwin',
    arch: 'arm64',
    sshHost: 'macbook',
    restartCommand: [
      'ssh',
      'macbook',
      'launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon',
    ],
  }),
});

const TARGET_NAMES = Object.freeze(Object.keys(TARGETS));

const VALUE_FLAGS = new Set([
  '--target',
  '--sha',
  '--machine-name',
  '--server-url',
  '--token-file',
  '--ready-timeout-sec',
]);
const BOOL_FLAGS = new Set(['--dry-run', '--rollback', '--help']);

const USAGE = `hot-update-runner: node scripts/ops/deploy/hot-update-runner.mjs --target ${TARGET_NAMES.join('|')} [options]

Options:
  --target <${TARGET_NAMES.join('|')}>   Runner machine to update (required)
  --sha <commit-ish>          Commit to build; default: main
  --dry-run                   Print the full plan without mutating either machine
  --rollback                  Restore the newest hot-update snapshot
  --machine-name <name>       Server machine name override
  --server-url <url>          Control-plane URL (default: ${DEFAULT_SERVER_URL})
  --token-file <path>         Owner token file (default: ~/.cairn-server/token)
  --ready-timeout-sec <sec>   Readiness timeout (default: ${DEFAULT_READY_TIMEOUT_SEC})
  --help                      Show this help`;

class ArgumentError extends Error {}
class ShaResolutionError extends Error {
  constructor(message) {
    super(message);
    this.exitCode = 2;
  }
}

const nodeFs = {
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  copyFileSync,
  renameSync,
  rmSync,
};

function stdoutOf(result) {
  if (typeof result === 'string') return result;
  return String(result?.stdout ?? '');
}

function defaultExec(cmd, args, opts = {}) {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, ...(opts.env ?? {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', rejectPromise);
    child.on('close', (code) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr });
      } else {
        const detail = stderr.trim() || stdout.trim() || `exit code ${code}`;
        const error = new Error(`${cmd} ${args.join(' ')} failed: ${detail}`);
        error.exitCode = code;
        rejectPromise(error);
      }
    });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

function depsWithDefaults(deps) {
  return {
    exec: deps.exec ?? defaultExec,
    fs: deps.fs ?? nodeFs,
    makeTempDir: deps.makeTempDir ?? (() => mkdtempSync(posix.join(tmpdir(), 'cairn-hot-update-'))),
    now: deps.now ?? (() => Date.now()),
    sleep:
      deps.sleep ??
      ((ms) =>
        new Promise((resolveSleep) => {
          setTimeout(resolveSleep, ms);
        })),
    pollIntervalMs: deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    runnerHandoffTimeoutMs: deps.runnerHandoffTimeoutMs ?? DEFAULT_RUNNER_HANDOFF_TIMEOUT_MS,
    platform: deps.platform ?? process.platform,
    env: deps.env ?? process.env,
    fetch: deps.fetch ?? globalThis.fetch,
    repoRoot: deps.repoRoot ?? REPO_ROOT,
  };
}

export function parseArgs(argv) {
  const opts = {
    target: undefined,
    sha: undefined,
    dryRun: false,
    rollback: false,
    machineName: undefined,
    serverUrl: DEFAULT_SERVER_URL,
    tokenFile: expandUserPath('~/.cairn-server/token'),
    readyTimeoutSec: DEFAULT_READY_TIMEOUT_SEC,
    help: false,
  };
  let shaProvided = false;

  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i];
    if (!raw.startsWith('-')) throw new ArgumentError(`Unexpected argument: ${raw}`);
    const eq = raw.indexOf('=');
    const flag = eq === -1 ? raw : raw.slice(0, eq);
    let value = eq === -1 ? undefined : raw.slice(eq + 1);

    if (BOOL_FLAGS.has(flag)) {
      if (value !== undefined) throw new ArgumentError(`Flag ${flag} does not take a value`);
      if (flag === '--dry-run') opts.dryRun = true;
      else if (flag === '--rollback') opts.rollback = true;
      else opts.help = true;
      continue;
    }
    if (!VALUE_FLAGS.has(flag)) throw new ArgumentError(`Unknown option: ${flag}`);
    if (value === undefined) {
      if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
        throw new ArgumentError(`Option ${flag} requires a value`);
      }
      value = argv[i + 1];
      i += 1;
    }
    if (value === '') throw new ArgumentError(`Option ${flag} requires a value`);

    switch (flag) {
      case '--target':
        if (!TARGET_NAMES.includes(value)) {
          throw new ArgumentError(
            `Invalid --target ${value}; expected ${TARGET_NAMES.join(' or ')}`,
          );
        }
        opts.target = value;
        break;
      case '--sha':
        opts.sha = value;
        shaProvided = true;
        break;
      case '--machine-name':
        opts.machineName = value;
        break;
      case '--server-url': {
        let parsed;
        try {
          parsed = new URL(value);
        } catch {
          throw new ArgumentError(`Invalid --server-url ${value}`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
          throw new ArgumentError(`Invalid --server-url ${value}; expected http or https`);
        }
        opts.serverUrl = parsed.toString().replace(/\/+$/, '');
        break;
      }
      case '--token-file':
        opts.tokenFile = expandUserPath(value);
        break;
      case '--ready-timeout-sec': {
        const parsed = Number(value);
        if (!Number.isFinite(parsed) || parsed <= 0) {
          throw new ArgumentError(
            `Invalid --ready-timeout-sec ${value}; expected a positive number`,
          );
        }
        opts.readyTimeoutSec = parsed;
        break;
      }
      default:
        break;
    }
  }

  if (opts.rollback && shaProvided) {
    throw new ArgumentError('--rollback and --sha cannot be used together');
  }
  if (!opts.help && opts.target === undefined) {
    throw new ArgumentError(`Missing required --target ${TARGET_NAMES.join('|')}`);
  }
  return opts;
}

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseSemver(version) {
  const match = SEMVER_RE.exec(version);
  if (match === null) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] === undefined ? [] : match[4].split('.'),
  };
}

export function isValidSemver(version) {
  return typeof version === 'string' && parseSemver(version) !== null;
}

function comparePrereleaseIdentifier(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    const diff = Number(left) - Number(right);
    return diff === 0 ? 0 : diff < 0 ? -1 : 1;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a === null || b === null)
    throw new Error(`Cannot compare invalid semver: ${left} vs ${right}`);
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let i = 0; i < length; i += 1) {
    if (a.prerelease[i] === undefined) return -1;
    if (b.prerelease[i] === undefined) return 1;
    const compared = comparePrereleaseIdentifier(a.prerelease[i], b.prerelease[i]);
    if (compared !== 0) return compared;
  }
  return 0;
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

export function stampVersion(sha, commitTimeSec) {
  const date = new Date(commitTimeSec * 1000);
  const commitTime = [
    date.getUTCFullYear(),
    pad2(date.getUTCMonth() + 1),
    pad2(date.getUTCDate()),
    pad2(date.getUTCHours()),
    pad2(date.getUTCMinutes()),
    pad2(date.getUTCSeconds()),
  ].join('');
  return `0.2.0-hot.${commitTime}.g${String(sha).slice(0, 7)}`;
}

export function assertStampIsNewer(stamp, versions) {
  if (!isValidSemver(stamp)) throw new Error(`Hot-update stamp is not valid semver: ${stamp}`);
  for (const version of versions) {
    if (version === null || version === undefined || version === '') continue;
    if (!isValidSemver(version) || compareSemver(stamp, version) <= 0) {
      throw new Error(`Hot-update stamp ${stamp} must be semver-newer than ${version}`);
    }
  }
}

export function parseAccessTokenContent(content) {
  let bareFallback = null;
  for (const rawLine of String(content ?? '').split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq < 0) {
      bareFallback ??= line;
      continue;
    }
    if (line.slice(0, eq).trim() !== 'CAIRN_TOKEN') continue;
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2) {
      const quote = value[0];
      if ((quote === '"' || quote === "'") && value[value.length - 1] === quote) {
        value = value.slice(1, -1);
      }
    }
    return value === '' ? null : value;
  }
  return bareFallback;
}

function readOwnerToken(fs, tokenFile) {
  let contents;
  try {
    contents = fs.readFileSync(tokenFile, 'utf8');
  } catch {
    throw new Error(`No Cairn owner token found in ${tokenFile}`);
  }
  const token = parseAccessTokenContent(contents);
  if (token === null || token === '') {
    throw new Error(`No Cairn owner token found in ${tokenFile}`);
  }
  return token;
}

function readRunnerProtocolWindow(fs, repoRoot) {
  const candidatePaths = [
    resolve(repoRoot, 'packages/shared/src/protocol/runner-protocol.ts'),
    resolve(repoRoot, 'packages/shared/src/protocol/machine-capabilities.ts'),
  ];
  let chosenPath = candidatePaths[0];
  let source;
  let lastError;
  for (const candidatePath of candidatePaths) {
    try {
      source = fs.readFileSync(candidatePath, 'utf8');
      chosenPath = candidatePath;
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (source === undefined) {
    throw new Error(
      `Unable to read runner protocol constants from ${candidatePaths[0]}: ${lastError?.message ?? 'missing'}`,
    );
  }
  const constantOf = (name) => {
    const match = new RegExp(`^export\\s+const\\s+${name}\\s*=\\s*(\\d+)\\s*;\\s*$`, 'm').exec(
      source,
    );
    if (match === null) {
      throw new Error(
        `Unable to read ${name} from ${chosenPath}; expected export const ${name} = <int>;`,
      );
    }
    return Number(match[1]);
  };
  return {
    min: constantOf('MIN_SUPPORTED_RUNNER_PROTOCOL'),
    max: constantOf('RUNNER_PROTOCOL_VERSION'),
  };
}

function shellQuote(value) {
  const text = String(value);
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function expandUserPath(path) {
  if (path === '~') return homedir();
  if (path.startsWith('~/')) return posix.join(homedir(), path.slice(2));
  return path;
}

function targetJoin(...parts) {
  return posix.join(...parts);
}

function makeLocalTargetOps({ fs, exec }) {
  return {
    exists: async (path) => fs.existsSync(path),
    readFile: async (path) => fs.readFileSync(path, 'utf8'),
    listDir: async (path) => fs.readdirSync(path),
    writeFile: async (path, contents) => fs.writeFileSync(path, contents),
    mkdir: async (path) => fs.mkdirSync(path, { recursive: true }),
    copyFile: async (source, destination) => fs.copyFileSync(source, destination),
    rename: async (source, destination) => fs.renameSync(source, destination),
    rm: async (path) => fs.rmSync(path, { recursive: true, force: true }),
    swap: async (installDir, backupPath, hotNew, pointerPath, snapshotName) => {
      let backedUp = false;
      try {
        if (backupPath !== null) {
          fs.renameSync(installDir, backupPath);
          backedUp = true;
        }
        fs.writeFileSync(pointerPath, `${snapshotName}\n`);
        fs.renameSync(hotNew, installDir);
      } catch (error) {
        if (backedUp && fs.existsSync(backupPath) && !fs.existsSync(installDir)) {
          try {
            fs.renameSync(backupPath, installDir);
            error.hotUpdateInstallRestored = true;
          } catch {}
        }
        throw error;
      }
    },
    copyTreeFromLocal: async (source, destination) => {
      await exec('cp', ['-a', source, destination]);
    },
    restart: async (restartCommand) => {
      await exec(restartCommand[0], restartCommand.slice(1));
    },
  };
}

function runnerLockProbeScript(lockPath) {
  return [
    `lock=${shellQuote(lockPath)}`,
    'pid=none',
    'if [ -f "$lock" ]; then pid=$(sed -E -n \'s/.*"pid"[[:space:]]*:[[:space:]]*([0-9]+).*/\\1/p\' "$lock" | head -n 1); fi',
    'case "$pid" in \'\'|*[!0-9]*) pid=none ;; esac',
    'alive=no',
    'exe=',
    'if [ "$pid" != none ] && kill -0 "$pid" 2>/dev/null; then alive=yes; exe=$(ps -ww -o args= -p "$pid" 2>/dev/null | head -n 1 | sed -e \'s/^[[:space:]]*//\' -e \'s/[[:space:]]*$//\'); fi',
    'job_running=no',
    'job_info=$(launchctl print gui/$(id -u)/com.xiechimon.cairn-daemon 2>/dev/null || true)',
    'case "$job_info" in *"pid = "[1-9]*|*"state = running"*) job_running=yes ;; esac',
    'printf \'LOCK_PID=%s\\nPID_ALIVE=%s\\nPID_EXE=%s\\nJOB_RUNNING=%s\\n\' "$pid" "$alive" "$exe" "$job_running"',
  ].join('; ');
}

function remoteShellArgs(script) {
  return ['/bin/sh', '-c', shellQuote(script)];
}

function makeSshTargetOps({ exec, host, lockPath }) {
  const ssh = async (script, input) => {
    return exec('ssh', [host, ...remoteShellArgs(script)], input === undefined ? {} : { input });
  };
  return {
    exists: async (path) => {
      const result = await ssh(
        `if [ -e ${shellQuote(path)} ]; then printf yes; else printf no; fi`,
      );
      return stdoutOf(result).trim() === 'yes';
    },
    readFile: async (path) => stdoutOf(await ssh(`cat ${shellQuote(path)}`)),
    listDir: async (path) =>
      stdoutOf(await ssh(`ls -1 ${shellQuote(path)}`))
        .split('\n')
        .filter((entry) => entry !== ''),
    writeFile: async (path, contents) => {
      await ssh(`cat > ${shellQuote(path)}`, contents);
    },
    mkdir: async (path) => {
      await ssh(`mkdir -p ${shellQuote(path)}`);
    },
    copyFile: async (source, destination) => {
      await ssh(`cp -p ${shellQuote(source)} ${shellQuote(destination)}`);
    },
    rename: async (source, destination) => {
      await ssh(`mv ${shellQuote(source)} ${shellQuote(destination)}`);
    },
    swap: async (installDir, backupPath, hotNew, pointerPath, snapshotName) => {
      const writePointer = `printf '%s\\n' ${shellQuote(snapshotName)} > ${shellQuote(pointerPath)}`;
      const activate = `mv ${shellQuote(hotNew)} ${shellQuote(installDir)}`;
      if (backupPath === null) {
        await ssh(`set -e; ${writePointer}; ${activate}`);
        return;
      }
      const backup = `mv ${shellQuote(installDir)} ${shellQuote(backupPath)}`;
      const restore = `if mv ${shellQuote(backupPath)} ${shellQuote(installDir)}; then exit ${SSH_SWAP_RESTORED_EXIT_CODE}; else exit 1; fi`;
      try {
        await ssh(
          `set -e; ${backup}; ${writePointer} || { ${restore}; }; ${activate} || { ${restore}; }`,
        );
      } catch (error) {
        if (error.exitCode === SSH_SWAP_RESTORED_EXIT_CODE) error.hotUpdateInstallRestored = true;
        throw error;
      }
    },
    rm: async (path) => {
      await ssh(`rm -rf ${shellQuote(path)}`);
    },
    copyTreeFromLocal: async (source, destination, seedFrom) => {
      // Seeded from the live install, so rsync sends only the files this build changed.
      await ssh(
        `if [ -d ${shellQuote(seedFrom)} ]; then cp -a ${shellQuote(seedFrom)} ${shellQuote(destination)}; else mkdir -p ${shellQuote(destination)}; fi`,
      );
      const rsyncArgs = [
        '-rlptcz',
        '--delete',
        '-e',
        'ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=4',
        `${source}/`,
        `${host}:${destination}/`,
      ];
      for (let attempt = 1; ; attempt += 1) {
        try {
          await exec('rsync', rsyncArgs);
          return;
        } catch (error) {
          if (attempt >= RSYNC_ATTEMPTS) throw error;
        }
      }
    },
    restart: async () => {
      await ssh('launchctl kickstart -k gui/$(id -u)/com.xiechimon.cairn-daemon');
    },
    probeRunnerLock: async () => stdoutOf(await ssh(runnerLockProbeScript(lockPath))),
    startRunner: async () => {
      await ssh('launchctl kickstart gui/$(id -u)/com.xiechimon.cairn-daemon');
    },
  };
}

function makeTargetOps(targetConfig, deps) {
  if (targetConfig.sshHost === null) return makeLocalTargetOps(deps);
  return makeSshTargetOps({
    exec: deps.exec,
    host: targetConfig.sshHost,
    lockPath: targetJoin(targetConfig.cairnHome, 'runner.lock'),
  });
}

function statePathOf(targetConfig) {
  return targetJoin(targetConfig.cairnHome, 'self-update', 'state.json');
}

function extractRunnerReleaseVersion(contents) {
  const match = /DAEMON_BUILD_RELEASE_VERSION\s*=\s*["']([^"']+)["']/.exec(contents);
  return match?.[1] ?? null;
}

function extractRunnerProtocolVersion(contents) {
  const match = /RUNNER_PROTOCOL_VERSION\s*=\s*(\d+)/.exec(contents);
  return match === null ? 0 : Number(match[1]);
}

async function readSnapshotRunnerProtocol(ops, snapshotDir) {
  const cliPath = targetJoin(snapshotDir, 'runner', 'dist', 'cli.mjs');
  if (!(await ops.exists(cliPath))) return 0;
  return extractRunnerProtocolVersion(await ops.readFile(cliPath));
}

function protocolInWindow(protocol, window) {
  return protocol >= window.min && protocol <= window.max;
}

function validSnapshotName(name) {
  return /^\d{8}T\d{9}Z$/.test(name);
}

async function readRollbackSnapshot(ops, hotUpdateDir, targetConfig, snapshotName) {
  if (!validSnapshotName(snapshotName)) {
    throw new Error(`Refusing invalid hot-update snapshot name: ${snapshotName}`);
  }
  const snapshotDir = targetJoin(hotUpdateDir, 'snapshots', snapshotName);
  const meta = JSON.parse(await ops.readFile(targetJoin(snapshotDir, 'meta.json')));
  if (meta.installDir !== targetConfig.installDir) {
    throw new Error(
      `Snapshot install dir ${meta.installDir ?? 'missing'} does not match ${targetConfig.installDir}`,
    );
  }
  return { snapshotName, snapshotDir, meta };
}

async function newestSnapshotInProtocolWindow(ops, snapshotsDir, pointerSnapshotName, window) {
  if (!(await ops.exists(snapshotsDir))) return null;
  const candidates = (await ops.listDir(snapshotsDir))
    .filter((entry) => entry !== pointerSnapshotName && validSnapshotName(entry))
    .sort()
    .reverse();
  for (const candidate of candidates) {
    const protocol = await readSnapshotRunnerProtocol(ops, targetJoin(snapshotsDir, candidate));
    if (protocolInWindow(protocol, window)) return candidate;
  }
  return null;
}

async function pruneSnapshots(ops, targetConfig, keptSnapshotName) {
  const snapshotsDir = targetJoin(targetConfig.cairnHome, 'hot-update', 'snapshots');
  const expired = (await ops.listDir(snapshotsDir)).filter(
    (name) => validSnapshotName(name) && name !== keptSnapshotName,
  );
  for (const name of expired) await ops.rm(targetJoin(snapshotsDir, name));
}

async function inspectTarget(ops, targetConfig) {
  const statePath = statePathOf(targetConfig);
  const stateJsonPresent = await ops.exists(statePath);
  let state = null;
  if (stateJsonPresent) {
    try {
      state = JSON.parse(await ops.readFile(statePath));
    } catch {
      state = null;
    }
  }
  const installDirPresent = await ops.exists(targetConfig.installDir);
  let previousVersion =
    typeof state?.activeVersion === 'string' && state.activeVersion !== ''
      ? state.activeVersion
      : null;
  if (previousVersion === null && installDirPresent) {
    const cliPath = targetJoin(targetConfig.installDir, 'dist', 'cli.mjs');
    if (await ops.exists(cliPath)) {
      try {
        previousVersion = extractRunnerReleaseVersion(await ops.readFile(cliPath));
      } catch {
        previousVersion = null;
      }
    }
  }
  return { state, stateJsonPresent, installDirPresent, previousVersion };
}

export async function resolveCommitTime(sha, deps) {
  let result;
  try {
    result = await deps.exec('git', ['show', '-s', '--format=%ct', String(sha)], {
      cwd: deps.repoRoot,
    });
  } catch (error) {
    throw new ShaResolutionError(
      `${sha} did not resolve to an integer commit time: ${error.message}`,
    );
  }
  const text = stdoutOf(result).trim();
  if (!/^\d+$/.test(text)) {
    throw new ShaResolutionError(`${sha} did not resolve to an integer commit time`);
  }
  const commitTimeSec = Number(text);
  if (!Number.isSafeInteger(commitTimeSec)) {
    throw new ShaResolutionError(`${sha} did not resolve to an integer commit time`);
  }
  return commitTimeSec;
}

export async function resolveCommitSha(input, deps) {
  const spec = input ?? 'main';
  let result;
  try {
    result = await deps.exec('git', ['rev-parse', '--verify', `${spec}^{commit}`], {
      cwd: deps.repoRoot,
    });
  } catch (error) {
    throw new ShaResolutionError(
      `${spec} did not resolve to a full 40-hex commit: ${error.message}`,
    );
  }
  const sha = stdoutOf(result).trim();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new ShaResolutionError(`${spec} did not resolve to a full 40-hex commit`);
  }
  return sha;
}

function timestampUtc(nowMs) {
  return new Date(nowMs).toISOString().replaceAll('-', '').replaceAll(':', '').replaceAll('.', '');
}

function buildStepPlan(targetConfig, stamp) {
  return [
    {
      cmd: 'pnpm',
      args: ['install', '--frozen-lockfile', '--ignore-scripts'],
      cwd: '<worktree>',
    },
    {
      cmd: 'pnpm',
      args: ['--filter', '@xiechimon/cairn-cli', 'build'],
      cwd: '<worktree>',
      env: { CAIRN_BUILD_VERSION: stamp },
    },
    {
      cmd: 'node',
      args: ['scripts/ops/release/stage-runner.mjs'],
      cwd: '<worktree>',
      env: { PLATFORM: targetConfig.platform, ARCH: targetConfig.arch },
    },
  ];
}

function dryRunPlan(opts, targetConfig, sha, stamp, deps, protocolWindow) {
  const snapshotName = timestampUtc(deps.now());
  const snapshotDir = targetJoin(targetConfig.cairnHome, 'hot-update', 'snapshots', snapshotName);
  return {
    ok: true,
    dryRun: true,
    target: opts.target,
    machineName: opts.machineName ?? targetConfig.machineName,
    sha,
    version: stamp,
    installDir: targetConfig.installDir,
    snapshot: {
      dir: snapshotDir,
      stateJson: targetJoin(snapshotDir, 'state.json'),
      metaJson: targetJoin(snapshotDir, 'meta.json'),
      runner: targetJoin(snapshotDir, 'runner'),
      pointer: targetJoin(targetConfig.cairnHome, 'hot-update', 'last-snapshot'),
    },
    build: {
      worktree: `<tmp>/hot-${sha.slice(0, 7)}`,
      steps: buildStepPlan(targetConfig, stamp),
    },
    transfer:
      targetConfig.sshHost === null
        ? { type: 'local-copy', destination: `${targetConfig.installDir}.hot-new` }
        : {
            type: 'rsync-over-ssh',
            host: targetConfig.sshHost,
            destination: `${targetConfig.installDir}.hot-new`,
          },
    restartCommand: targetConfig.restartCommand,
    readiness: {
      serverUrl: opts.serverUrl,
      tokenFile: opts.tokenFile,
      machineName: opts.machineName ?? targetConfig.machineName,
      restartedAt: '<captured immediately after restart returns>',
      version: stamp,
      condition: `online === true && lastSeenAt >= restartedAt && capabilities.runnerReleaseVersion === ${JSON.stringify(stamp)} && (capabilities.runnerProtocolVersion ?? 0) >= ${protocolWindow.min} && (capabilities.runnerProtocolVersion ?? 0) <= ${protocolWindow.max}`,
      protocolWindow: { min: protocolWindow.min, max: protocolWindow.max },
      timeoutSec: opts.readyTimeoutSec,
      pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
    },
  };
}

async function cleanupBuildWorktree(build, deps) {
  if (build === null || build.cleaned) return;
  build.cleaned = true;
  let cleanupError = null;
  if (build.worktreeAdded) {
    try {
      await deps.exec('git', ['worktree', 'remove', '--force', build.worktree], {
        cwd: deps.repoRoot,
      });
    } catch (error) {
      cleanupError = error;
    }
  }
  try {
    deps.fs.rmSync(build.tempDir, { recursive: true, force: true });
  } catch (error) {
    cleanupError ??= error;
  }
  if (cleanupError !== null) throw cleanupError;
}

async function buildRunner({ sha, stamp, targetConfig, deps }) {
  const tempDir = deps.makeTempDir();
  const worktree = targetJoin(tempDir, `hot-${sha.slice(0, 7)}`);
  const stagedRunner = targetJoin(worktree, 'apps', 'daemon', '.staged-runner');
  const stagedCli = targetJoin(stagedRunner, 'dist', 'cli.mjs');
  const build = {
    tempDir,
    worktree,
    stagedRunner,
    stagedCli,
    worktreeAdded: false,
    cleaned: false,
  };
  try {
    await deps.exec('git', ['worktree', 'add', '--detach', worktree, sha], { cwd: deps.repoRoot });
    build.worktreeAdded = true;
    if (targetConfig.platform !== deps.platform) {
      const stageRunnerScript = targetJoin(
        worktree,
        'scripts',
        'ops',
        'release',
        'stage-runner.mjs',
      );
      let script = '';
      try {
        script = deps.fs.readFileSync(stageRunnerScript, 'utf8');
      } catch {}
      if (!script.includes('process.env.PLATFORM')) {
        throw new Error(
          `stage-runner.mjs at ${sha} ignores PLATFORM; cannot cross-stage for ${targetConfig.platform}/${targetConfig.arch}`,
        );
      }
    }
    await deps.exec('pnpm', ['install', '--frozen-lockfile', '--ignore-scripts'], {
      cwd: worktree,
      env: deps.env,
    });
    await deps.exec('pnpm', ['--filter', '@xiechimon/cairn-cli', 'build'], {
      cwd: worktree,
      env: { ...deps.env, CAIRN_BUILD_VERSION: stamp },
    });
    await deps.exec('node', ['scripts/ops/release/stage-runner.mjs'], {
      cwd: worktree,
      env: {
        ...deps.env,
        CAIRN_BUILD_VERSION: stamp,
        PLATFORM: targetConfig.platform,
        ARCH: targetConfig.arch,
      },
    });
    if (targetConfig.platform === deps.platform) {
      await deps.exec('node', [stagedCli, '--version'], { cwd: worktree });
    }
    const bundled = deps.fs.readFileSync(stagedCli, 'utf8');
    if (!bundled.includes(stamp)) {
      throw new Error(`staged runner ${stagedCli} does not contain build stamp ${stamp}`);
    }
    const transferRunner = targetJoin(tempDir, 'runner-staged');
    deps.fs.renameSync(stagedRunner, transferRunner);
    build.stagedRunner = transferRunner;
    return build;
  } catch (error) {
    try {
      await cleanupBuildWorktree(build, deps);
    } catch {}
    throw error;
  }
}

async function createSnapshot({ ops, targetConfig, inspection, sha, stamp, deps, target }) {
  const snapshotName = timestampUtc(deps.now());
  const snapshotDir = targetJoin(targetConfig.cairnHome, 'hot-update', 'snapshots', snapshotName);
  const snapshotState = targetJoin(snapshotDir, 'state.json');
  const metaPath = targetJoin(snapshotDir, 'meta.json');
  const runnerBackup = targetJoin(snapshotDir, 'runner');
  await ops.mkdir(snapshotDir);
  if (inspection.stateJsonPresent) {
    await ops.copyFile(statePathOf(targetConfig), snapshotState);
  }
  const meta = {
    target,
    createdAt: new Date(deps.now()).toISOString(),
    installDir: targetConfig.installDir,
    installDirPresent: inspection.installDirPresent,
    previousVersion: inspection.previousVersion,
    sha,
    version: stamp,
    stateJsonPresent: inspection.stateJsonPresent,
  };
  await ops.writeFile(metaPath, `${JSON.stringify(meta, null, 2)}\n`);
  return { snapshotName, snapshotDir, snapshotState, metaPath, runnerBackup, meta };
}

async function fetchJson(fetchImpl, serverUrl, path, token) {
  const base = `${serverUrl.replace(/\/+$/, '')}/`;
  const response = await fetchImpl(new URL(path.slice(1), base), {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`GET ${path} returned HTTP ${response.status}`);
  return response.json();
}

function readinessExpectationOf(opts) {
  return {
    expectedVersion: typeof opts.expectedVersion === 'string' ? opts.expectedVersion : undefined,
    protocolWindow: opts.protocolWindow ?? null,
  };
}

function machineReadinessStatus(machine, machineName, restartedAt, expectation) {
  const expectsVersion = expectation.expectedVersion !== undefined;
  const window = expectation.protocolWindow;
  const windowText = window === null ? '' : ` window=[${window.min},${window.max}]`;

  if (machine === undefined || machine === null) {
    const versionText = expectsVersion ? ' version=missing' : '';
    const protocolText = window === null ? '' : ' protocol=0';
    return {
      ready: false,
      reason: `machine ${machineName} is not enrolled online=missing lastSeenAt=missing${versionText}${protocolText}${windowText} failing=enrollment`,
    };
  }

  const rawVersion = machine.capabilities?.runnerReleaseVersion;
  const version = typeof rawVersion === 'string' ? rawVersion : undefined;
  const rawProtocol = machine.capabilities?.runnerProtocolVersion;
  const protocol =
    typeof rawProtocol === 'number' && Number.isFinite(rawProtocol) ? rawProtocol : 0;
  const failures = [];
  if (machine.name !== machineName && machine.id !== machineName) failures.push('name');
  if (machine.online !== true) failures.push('online');
  if (typeof machine.lastSeenAt !== 'number' || machine.lastSeenAt < restartedAt) {
    failures.push('lastSeenAt');
  }
  if (expectsVersion && version !== expectation.expectedVersion) failures.push('version');
  if (window !== null && (protocol < window.min || protocol > window.max)) {
    failures.push('protocol');
  }

  const versionText = expectsVersion ? ` version=${version ?? 'missing'}` : '';
  const protocolText = window === null ? '' : ` protocol=${protocol}`;
  const suffix = failures.length === 0 ? '' : ` failing=${failures.join(',')}`;
  return {
    ready: failures.length === 0,
    reason: `machine ${machineName} is online=${machine.online} lastSeenAt=${machine.lastSeenAt ?? 'missing'}${versionText}${protocolText}${windowText}${suffix}`,
  };
}

function lastSeenOf(machine) {
  return typeof machine?.lastSeenAt === 'number' && Number.isFinite(machine.lastSeenAt)
    ? machine.lastSeenAt
    : Number.NEGATIVE_INFINITY;
}

function mostRecentlySeen(machines) {
  let newest;
  for (const machine of machines) {
    if (newest === undefined || lastSeenOf(machine) > lastSeenOf(newest)) newest = machine;
  }
  return newest;
}

export async function waitForRunnerReady(opts, deps = {}) {
  const effective = depsWithDefaults(deps);
  const token = opts.token;
  if (typeof token !== 'string' || token === '') {
    throw new Error('waitForRunnerReady requires a Cairn owner token');
  }
  const timeoutMs = opts.timeoutSec * 1000;
  const started = effective.now();
  let lastReason = 'machine has not been polled yet';

  for (;;) {
    try {
      const teams = await fetchJson(effective.fetch, opts.serverUrl, '/api/teams', token);
      const teamId = Array.isArray(teams) ? teams[0]?.id : undefined;
      if (typeof teamId !== 'string' || teamId === '') {
        lastReason = '/api/teams did not return a team id';
      } else {
        const machines = await fetchJson(
          effective.fetch,
          opts.serverUrl,
          `/api/teams/${encodeURIComponent(teamId)}/machines`,
          token,
        );
        const machine = mostRecentlySeen(
          Array.isArray(machines)
            ? machines.filter(
                (entry) => entry?.name === opts.machineName || entry?.id === opts.machineName,
              )
            : [],
        );
        const status = machineReadinessStatus(
          machine,
          opts.machineName,
          opts.restartedAt,
          readinessExpectationOf(opts),
        );
        if (status.ready) return machine;
        lastReason = status.reason;
      }
    } catch (error) {
      lastReason = error.message;
    }

    const elapsed = effective.now() - started;
    if (elapsed >= timeoutMs) {
      throw new Error(
        `Timed out waiting for ${opts.machineName} to become ready after ${opts.timeoutSec}s: ${lastReason}`,
      );
    }
    await effective.sleep(Math.min(effective.pollIntervalMs, timeoutMs - elapsed));
  }
}

function parseRunnerLockProbe(output) {
  const fields = new Map();
  for (const line of output.split('\n')) {
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    fields.set(line.slice(0, eq), line.slice(eq + 1));
  }
  for (const key of ['LOCK_PID', 'PID_ALIVE', 'PID_EXE', 'JOB_RUNNING']) {
    if (!fields.has(key)) return null;
  }
  const pidText = fields.get('LOCK_PID');
  if (pidText !== 'none' && !/^\d+$/.test(pidText)) return null;
  return {
    lockPid: pidText === 'none' ? null : Number(pidText),
    pidAlive: fields.get('PID_ALIVE') === 'yes',
    executablePath: fields.get('PID_EXE') ?? '',
    jobRunning: fields.get('JOB_RUNNING') === 'yes',
  };
}

function describeRunnerLockProbe(probe) {
  if (probe === null) return 'probe output was malformed';
  return [
    `lockPid=${probe.lockPid ?? 'none'}`,
    `alive=${probe.pidAlive}`,
    `exe=${probe.executablePath === '' ? 'missing' : probe.executablePath}`,
    `jobRunning=${probe.jobRunning}`,
  ].join(' ');
}

async function waitForRunnerLockHandoff(ops, targetConfig, deps, previousLockPid) {
  const timeoutMs = deps.runnerHandoffTimeoutMs;
  const started = deps.now();
  let plainKickstartIssued = false;
  let lastStatus = 'runner lock has not been probed yet';

  for (;;) {
    let probeOutput = '';
    try {
      probeOutput = await ops.probeRunnerLock();
    } catch (error) {
      lastStatus = `probe failed: ${error.message}`;
    }
    const probe = parseRunnerLockProbe(probeOutput);
    let startStoppedJob = false;
    if (probe !== null) {
      if (
        probe.lockPid !== null &&
        probe.pidAlive &&
        probe.jobRunning === true &&
        probe.lockPid !== previousLockPid
      ) {
        return;
      }
      lastStatus = describeRunnerLockProbe(probe);
      const lockFree = probe.lockPid === null || probe.pidAlive !== true;
      startStoppedJob = lockFree && !probe.jobRunning && !plainKickstartIssued;
    } else if (!lastStatus.startsWith('probe failed')) {
      lastStatus = describeRunnerLockProbe(null);
    }

    const elapsed = deps.now() - started;
    if (elapsed >= timeoutMs) {
      throw new Error(
        `Timed out waiting for runner.lock handoff on ${targetConfig.machineName} after ${Math.ceil(timeoutMs / 1000)}s: ${lastStatus}`,
      );
    }
    if (startStoppedJob) {
      await ops.startRunner();
      plainKickstartIssued = true;
      lastStatus = `${lastStatus}; issued launchctl kickstart without -k`;
    }
    await deps.sleep(Math.min(deps.pollIntervalMs, timeoutMs - elapsed));
  }
}

async function previousRunnerLockPid(ops) {
  try {
    const probe = parseRunnerLockProbe(await ops.probeRunnerLock());
    if (probe?.pidAlive === true) return probe.lockPid;
  } catch {}
  return null;
}

async function restartTarget(ops, targetConfig, deps) {
  const waitsForHandoff = targetConfig.sshHost !== null && targetConfig.platform === 'darwin';
  const previousLockPid = waitsForHandoff ? await previousRunnerLockPid(ops) : null;
  await ops.restart(targetConfig.restartCommand);
  if (waitsForHandoff) {
    await waitForRunnerLockHandoff(ops, targetConfig, deps, previousLockPid);
  }
}

async function performRollback(opts, deps, ownerToken, explicitSnapshotName = undefined) {
  const targetConfig = TARGETS[opts.target];
  if (targetConfig === undefined) throw new Error(`Invalid target ${opts.target}`);
  const ops = makeTargetOps(targetConfig, deps);
  const hotUpdateDir = targetJoin(targetConfig.cairnHome, 'hot-update');
  const pointerPath = targetJoin(hotUpdateDir, 'last-snapshot');
  let snapshotName = explicitSnapshotName;
  if (snapshotName === undefined) {
    if (!(await ops.exists(pointerPath))) {
      throw new Error(`No hot-update snapshot pointer exists at ${pointerPath}`);
    }
    snapshotName = (await ops.readFile(pointerPath)).trim();
  }
  let snapshot = await readRollbackSnapshot(ops, hotUpdateDir, targetConfig, snapshotName);
  if (explicitSnapshotName === undefined && snapshot.meta.installDirPresent === true) {
    const pointerRunnerBackup = targetJoin(snapshot.snapshotDir, 'runner');
    if (!(await ops.exists(pointerRunnerBackup))) {
      throw new Error(`Hot-update snapshot runner is missing at ${pointerRunnerBackup}`);
    }
    const protocolWindow = readRunnerProtocolWindow(deps.fs, deps.repoRoot);
    const protocol = await readSnapshotRunnerProtocol(ops, snapshot.snapshotDir);
    if (!protocolInWindow(protocol, protocolWindow)) {
      const fallback = await newestSnapshotInProtocolWindow(
        ops,
        targetJoin(hotUpdateDir, 'snapshots'),
        snapshotName,
        protocolWindow,
      );
      if (fallback === null) {
        const previousVersion = String(snapshot.meta.previousVersion);
        throw new Error(
          `Refusing rollback: snapshot ${snapshotName} runner protocol ${protocol} is outside the current window [${protocolWindow.min},${protocolWindow.max}] (version ${previousVersion}); no snapshot inside the window exists`,
        );
      }
      snapshotName = fallback;
      snapshot = await readRollbackSnapshot(ops, hotUpdateDir, targetConfig, snapshotName);
    }
  }
  const snapshotDir = snapshot.snapshotDir;
  const meta = snapshot.meta;
  const runnerBackup = targetJoin(snapshotDir, 'runner');
  if (meta.installDirPresent === true && !(await ops.exists(runnerBackup))) {
    throw new Error(`Hot-update snapshot runner is missing at ${runnerBackup}`);
  }
  const snapshotState = targetJoin(snapshotDir, 'state.json');
  if (meta.stateJsonPresent === true && !(await ops.exists(snapshotState))) {
    throw new Error(`Hot-update snapshot state.json is missing at ${snapshotState}`);
  }

  const failedDir = `${targetConfig.installDir}.hot-failed-${timestampUtc(deps.now())}`;
  if (await ops.exists(targetConfig.installDir)) {
    await ops.rename(targetConfig.installDir, failedDir);
  }
  if (meta.installDirPresent === true) {
    await ops.rename(targetJoin(snapshotDir, 'runner'), targetConfig.installDir);
  }

  const statePath = statePathOf(targetConfig);
  if (meta.stateJsonPresent === true) {
    const stateParent = dirname(statePath);
    if (!(await ops.exists(stateParent))) await ops.mkdir(stateParent);
    await ops.copyFile(targetJoin(snapshotDir, 'state.json'), statePath);
  } else if (await ops.exists(statePath)) {
    await ops.rm(statePath);
  }

  await restartTarget(ops, targetConfig, deps);
  const restartedAt = deps.now();
  const expectedVersion = typeof meta.previousVersion === 'string' ? meta.previousVersion : null;
  let machine = null;
  let readinessError = null;
  try {
    machine = await waitForRunnerReady(
      {
        serverUrl: opts.serverUrl,
        token: ownerToken,
        machineName: opts.machineName ?? targetConfig.machineName,
        restartedAt,
        timeoutSec: opts.readyTimeoutSec,
        expectedVersion:
          typeof meta.previousVersion === 'string' ? meta.previousVersion : undefined,
        protocolWindow: null,
      },
      deps,
    );
  } catch (error) {
    readinessError = error;
  }
  if (readinessError !== null) {
    return {
      ok: false,
      rollback: true,
      rolledBack: true,
      target: opts.target,
      version: expectedVersion,
      error: readinessError.message,
      exitCode: 1,
    };
  }
  if (await ops.exists(pointerPath)) await ops.rm(pointerPath);
  return {
    ok: true,
    rollback: true,
    rolledBack: true,
    target: opts.target,
    version: expectedVersion,
    machine: machine?.name ?? opts.machineName ?? targetConfig.machineName,
    exitCode: 0,
  };
}

async function rollbackAfterFailedInstall(opts, deps, ownerToken, cause, snapshotName) {
  if (cause.hotUpdateInstallRestored === true) {
    return {
      ok: false,
      rolledBack: true,
      target: opts.target,
      error: cause.message,
      exitCode: 1,
    };
  }
  try {
    const rollback = await performRollback(opts, deps, ownerToken, snapshotName);
    return {
      ok: false,
      rolledBack: true,
      target: opts.target,
      error: cause.message,
      rollback,
      exitCode: 1,
    };
  } catch (rollbackError) {
    return {
      ok: false,
      rolledBack: false,
      target: opts.target,
      error: cause.message,
      rollbackError: rollbackError.message,
      exitCode: 1,
    };
  }
}

async function installHotUpdate(opts, deps, sha, stamp, ownerToken, protocolWindow) {
  const targetConfig = TARGETS[opts.target];
  const ops = makeTargetOps(targetConfig, deps);
  const initialInspection = await inspectTarget(ops, targetConfig);
  assertStampIsNewer(stamp, [
    FEED_LATEST_VERSION,
    initialInspection.state?.activeVersion,
    initialInspection.state?.previousVersion,
  ]);

  const build = await buildRunner({ sha, stamp, targetConfig, deps });
  let buildCleaned = false;
  try {
    const inspection = await inspectTarget(ops, targetConfig);
    assertStampIsNewer(stamp, [
      FEED_LATEST_VERSION,
      inspection.state?.activeVersion,
      inspection.state?.previousVersion,
    ]);
    const snapshot = await createSnapshot({
      ops,
      targetConfig,
      inspection,
      sha,
      stamp,
      deps,
      target: opts.target,
    });
    const hotNew = `${targetConfig.installDir}.hot-new`;
    await ops.rm(hotNew);
    await ops.copyTreeFromLocal(build.stagedRunner, hotNew, targetConfig.installDir);
    await cleanupBuildWorktree(build, deps);
    buildCleaned = true;

    try {
      await ops.swap(
        targetConfig.installDir,
        inspection.installDirPresent ? snapshot.runnerBackup : null,
        hotNew,
        targetJoin(targetConfig.cairnHome, 'hot-update', 'last-snapshot'),
        snapshot.snapshotName,
      );
      await restartTarget(ops, targetConfig, deps);
      const restartedAt = deps.now();
      const machine = await waitForRunnerReady(
        {
          serverUrl: opts.serverUrl,
          token: ownerToken,
          machineName: opts.machineName ?? targetConfig.machineName,
          restartedAt,
          timeoutSec: opts.readyTimeoutSec,
          expectedVersion: stamp,
          protocolWindow,
        },
        deps,
      );
      await pruneSnapshots(ops, targetConfig, snapshot.snapshotName).catch((error) =>
        console.error(`old hot-update snapshots were not removed: ${error.message}`),
      );
      return {
        ok: true,
        target: opts.target,
        sha,
        version: stamp,
        machine: machine?.name ?? opts.machineName ?? targetConfig.machineName,
        exitCode: 0,
      };
    } catch (error) {
      return await rollbackAfterFailedInstall(opts, deps, ownerToken, error, snapshot.snapshotName);
    }
  } finally {
    if (!buildCleaned) {
      try {
        await cleanupBuildWorktree(build, deps);
      } catch {}
    }
  }
}

export async function runHotUpdate(rawOpts, rawDeps = {}) {
  const deps = depsWithDefaults(rawDeps);
  const opts = {
    serverUrl: DEFAULT_SERVER_URL,
    tokenFile: expandUserPath('~/.cairn-server/token'),
    readyTimeoutSec: DEFAULT_READY_TIMEOUT_SEC,
    ...rawOpts,
  };
  opts.tokenFile = expandUserPath(opts.tokenFile);
  const targetConfig = TARGETS[opts.target];
  if (targetConfig === undefined) throw new Error(`Invalid target ${opts.target}`);

  const ownerToken = opts.dryRun === true ? null : readOwnerToken(deps.fs, opts.tokenFile);

  if (opts.rollback === true) {
    if (opts.dryRun === true) {
      return {
        ok: true,
        dryRun: true,
        rollback: true,
        target: opts.target,
        installDir: targetConfig.installDir,
        snapshotDir: targetJoin(
          targetConfig.cairnHome,
          'hot-update',
          'snapshots',
          '<last-snapshot>',
        ),
        restartCommand: targetConfig.restartCommand,
        readiness: {
          serverUrl: opts.serverUrl,
          tokenFile: opts.tokenFile,
          machineName: opts.machineName ?? targetConfig.machineName,
          restartedAt: '<captured immediately after restart returns>',
          condition:
            "online === true && lastSeenAt >= restartedAt && (typeof snapshotMeta.previousVersion !== 'string' || capabilities.runnerReleaseVersion === snapshotMeta.previousVersion)",
          protocolWindow: null,
          timeoutSec: opts.readyTimeoutSec,
          pollIntervalMs: DEFAULT_POLL_INTERVAL_MS,
        },
      };
    }
    return performRollback(opts, deps, ownerToken);
  }

  const sha = await resolveCommitSha(opts.sha, deps);
  const commitTimeSec = await resolveCommitTime(sha, deps);
  const stamp = stampVersion(sha, commitTimeSec);
  assertStampIsNewer(stamp, [FEED_LATEST_VERSION]);
  const protocolWindow = readRunnerProtocolWindow(deps.fs, deps.repoRoot);
  if (opts.dryRun === true) {
    return dryRunPlan(opts, targetConfig, sha, stamp, deps, protocolWindow);
  }
  return installHotUpdate(opts, deps, sha, stamp, ownerToken, protocolWindow);
}

function printableResult(result) {
  if (result.dryRun === true || result.rollback === true || result.ok !== true) {
    const { exitCode, ...printable } = result;
    return printable;
  }
  return {
    ok: true,
    target: result.target,
    sha: result.sha,
    version: result.version,
    machine: result.machine,
  };
}

export async function main(argv = process.argv.slice(2), deps = {}, io = {}) {
  const stdout = io.stdout ?? ((line) => console.log(line));
  const stderr = io.stderr ?? ((line) => console.error(line));
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (error) {
    stderr(`hot-update-runner: ${error.message}`);
    return 2;
  }
  if (opts.help) {
    stdout(USAGE);
    return 0;
  }
  try {
    const result = await runHotUpdate(opts, deps);
    stdout(JSON.stringify(printableResult(result)));
    return result.exitCode ?? (result.ok === true ? 0 : 1);
  } catch (error) {
    stdout(JSON.stringify({ ok: false, rolledBack: false, error: error.message }));
    return error.exitCode === 2 ? 2 : 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().then((code) => {
    process.exitCode = code;
  });
}
