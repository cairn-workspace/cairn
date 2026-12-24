#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { OWNER_ENV, spawnOwned } from '../../testing/owned-process.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../../..');
const DEFAULT_BRANCH = 'origin/dev';
const DEFAULT_INTERVAL_SEC = 30;
const STOP_TIMEOUT_MS = 10_000;
const CRASH_RESTART_DELAY_MS = 3_000;

function usage() {
  console.log(`Usage: node scripts/ops/deploy/dev-runner-sync.mjs [options]

Options:
  --server <url>     Cairn server URL (default: CAIRN_SERVER)
  --branch <ref>     Remote branch to track (default: ${DEFAULT_BRANCH})
  --interval <sec>   Poll interval in seconds (default: ${DEFAULT_INTERVAL_SEC})
  --home <dir>       Optional CAIRN_HOME override
  --name <name>      Optional runner --name
  --team <teamId>    Optional runner --team
  -h, --help         Show this help message`);
}

function parseArgs(argv) {
  const opts = {
    serverUrl: process.env.CAIRN_SERVER || '',
    branchRef: DEFAULT_BRANCH,
    intervalSec: DEFAULT_INTERVAL_SEC,
    cairnHome: process.env.CAIRN_HOME ? resolve(process.env.CAIRN_HOME) : '',
    name: '',
    team: '',
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--server') {
      opts.serverUrl = argv[++i] || '';
    } else if (arg.startsWith('--server=')) {
      opts.serverUrl = arg.slice('--server='.length);
    } else if (arg === '--branch') {
      opts.branchRef = argv[++i] || '';
    } else if (arg.startsWith('--branch=')) {
      opts.branchRef = arg.slice('--branch='.length);
    } else if (arg === '--interval') {
      opts.intervalSec = Number(argv[++i]);
    } else if (arg.startsWith('--interval=')) {
      opts.intervalSec = Number(arg.slice('--interval='.length));
    } else if (arg === '--home') {
      const val = argv[++i];
      if (!val) throw new Error('Missing value for --home');
      opts.cairnHome = resolve(val);
    } else if (arg.startsWith('--home=')) {
      const val = arg.slice('--home='.length);
      if (!val) throw new Error('Missing value for --home');
      opts.cairnHome = resolve(val);
    } else if (arg === '--name') {
      opts.name = argv[++i] || '';
    } else if (arg.startsWith('--name=')) {
      opts.name = arg.slice('--name='.length);
    } else if (arg === '--team') {
      opts.team = argv[++i] || '';
    } else if (arg.startsWith('--team=')) {
      opts.team = arg.slice('--team='.length);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (!opts.help) {
    if (!opts.serverUrl) {
      throw new Error('Missing --server <url> (or CAIRN_SERVER env var)');
    }
    if (!opts.branchRef) {
      throw new Error('Missing --branch <ref>');
    }
    if (!Number.isFinite(opts.intervalSec) || opts.intervalSec <= 0) {
      throw new Error(`Invalid --interval "${opts.intervalSec}" (must be > 0)`);
    }
  }
  return opts;
}

function parseBranchRef(branchRef) {
  const slashIdx = branchRef.indexOf('/');
  if (slashIdx > 0 && slashIdx < branchRef.length - 1) {
    return {
      remote: branchRef.slice(0, slashIdx),
      branch: branchRef.slice(slashIdx + 1),
      trackingRef: branchRef,
    };
  }
  return {
    remote: 'origin',
    branch: branchRef,
    trackingRef: `origin/${branchRef}`,
  };
}

async function git(args) {
  const { stdout } = await execFileAsync('git', args, { cwd: REPO_ROOT, encoding: 'utf8' });
  return stdout.trim();
}

/**
 * Cross-platform (macOS + Linux) check for whether the runner process has any
 * active worker/agent child processes. `tsx` spawns a single `node` child;
 * when idle that `node` process has no children, whereas an active busy step
 * spawns worker/agent/tool subprocesses beneath it.
 */
function procMatchesOwner(pid, ownerId, unit) {
  if (process.platform !== 'linux') return false;
  if (unit) {
    try {
      if (readFileSync(`/proc/${pid}/cgroup`, 'utf8').includes(`${unit}.scope`)) return true;
    } catch {}
  }
  if (ownerId) {
    try {
      const prefix = `${OWNER_ENV}=`;
      for (const entry of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
        if (entry.startsWith(prefix) && entry.slice(prefix.length).split(',').includes(ownerId)) {
          return true;
        }
      }
    } catch {}
  }
  return false;
}

/**
 * Cross-platform (macOS + Linux scope/group) check for whether the owned runner
 * tree has active worker/agent/tool child processes beyond `tsx` + idle `esbuild --ping`.
 */
export async function isRunnerBusy(target) {
  const rootPid = typeof target === 'number' ? target : (target?.child?.pid ?? null);
  const ownerId = typeof target === 'object' && target !== null ? (target.id ?? null) : null;
  const unit = typeof target === 'object' && target !== null ? (target.unit ?? null) : null;
  if (!rootPid && !ownerId && !unit) return false;
  try {
    const { stdout } = await execFileAsync('ps', ['-eo', 'pid=,ppid=,args='], {
      encoding: 'utf8',
    });
    const byPid = new Map();
    const childrenByPpid = new Map();
    for (const rawLine of stdout.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      const match = line.match(/^(\d+)\s+(\d+)\s+(.+)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const args = match[3].trim();
      if (pid === process.pid) continue;
      byPid.set(pid, { pid, ppid, args });
      if (!childrenByPpid.has(ppid)) childrenByPpid.set(ppid, []);
      childrenByPpid.get(ppid).push(pid);
    }

    const memberPids = new Set();
    const visit = (startPid) => {
      const queue = [startPid];
      while (queue.length > 0) {
        const cur = queue.shift();
        if (memberPids.has(cur)) continue;
        const info = byPid.get(cur);
        if (!info || (info.args.includes('owned-process.mjs') && info.args.includes('--sentinel')))
          continue;
        memberPids.add(cur);
        for (const childPid of childrenByPpid.get(cur) ?? []) queue.push(childPid);
      }
    };
    if (rootPid && byPid.has(rootPid)) visit(rootPid);
    if (ownerId || unit) {
      for (const pid of byPid.keys()) {
        if (!memberPids.has(pid) && procMatchesOwner(pid, ownerId, unit)) visit(pid);
      }
    }
    if (memberPids.size === 0) return false;

    const isEsbuildPing = (args) => /\besbuild\b/.test(args) && args.includes('--ping');
    const isWrapper = (args) => /^(?:\S*\/)?(?:systemd-run|setpriv|env)\b/.test(args);
    const cliPids = [...memberPids].filter((pid) => {
      const info = byPid.get(pid);
      return Boolean(info && !isWrapper(info.args) && /\bsrc\/cli\.ts\b/.test(info.args));
    });
    const cliSet = new Set(cliPids);
    const leafDaemons = cliPids.filter(
      (pid) => !(childrenByPpid.get(pid) ?? []).some((c) => cliSet.has(c)),
    );
    const rootsToCheck = leafDaemons.length > 0 ? leafDaemons : [...memberPids];
    for (const daemonPid of rootsToCheck) {
      for (const childPid of childrenByPpid.get(daemonPid) ?? []) {
        if (leafDaemons.length === 0 && cliSet.has(childPid)) continue;
        const childInfo = byPid.get(childPid);
        if (!childInfo) continue;
        if (childInfo.args.includes('owned-process.mjs') && childInfo.args.includes('--sentinel'))
          continue;
        if (isEsbuildPing(childInfo.args)) continue;
        if (leafDaemons.length > 0) return true;
      }
    }
    return false;
  } catch (err) {
    console.warn(
      `[dev-runner-sync] unable to inspect process tree (${err instanceof Error ? err.message : String(err)}); treating runner as busy`,
    );
    return true;
  }
}

async function stopRunnerChild(owned) {
  if (!owned) return;
  await owned.stop();
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    return;
  }

  const tsxBin = join(REPO_ROOT, 'node_modules', '.bin', 'tsx');
  if (!existsSync(tsxBin)) {
    throw new Error(`Missing tsx binary at ${tsxBin}; run pnpm install first`);
  }

  const { remote, branch, trackingRef } = parseBranchRef(opts.branchRef);
  const runnerArgs = ['apps/daemon/src/cli.ts', 'start', '-f', '--server', opts.serverUrl];
  if (opts.name) runnerArgs.push('--name', opts.name);
  if (opts.team) runnerArgs.push('--team', opts.team);

  let runnerOwned = null;
  let shuttingDown = false;
  let intentionalStop = false;
  let pollInFlight = false;
  let restartTimer = null;

  const spawnRunner = () => {
    if (shuttingDown) return;
    intentionalStop = false;
    const env = { ...process.env };
    if (opts.cairnHome) env.CAIRN_HOME = opts.cairnHome;
    console.log(`[dev-runner-sync] starting runner: tsx ${runnerArgs.join(' ')}`);
    const owned = spawnOwned(tsxBin, runnerArgs, {
      cwd: REPO_ROOT,
      env,
      stdio: 'inherit',
      name: 'dev-runner-sync',
      graceMs: STOP_TIMEOUT_MS,
    });
    runnerOwned = owned;
    owned.exited.then(({ code, signal, error }) => {
      if (runnerOwned === owned) runnerOwned = null;
      if (shuttingDown || intentionalStop) return;
      const reason = error ? error.message : (signal ?? `code ${code}`);
      console.warn(
        `[dev-runner-sync] runner exited unexpectedly (${reason}); restarting in ${CRASH_RESTART_DELAY_MS / 1000}s`,
      );
      restartTimer = setTimeout(() => {
        restartTimer = null;
        spawnRunner();
      }, CRASH_RESTART_DELAY_MS);
    });
  };

  const pollOnce = async () => {
    if (shuttingDown || pollInFlight) return;
    pollInFlight = true;
    try {
      await git(['fetch', remote, branch]);
      const localHead = await git(['rev-parse', 'HEAD']);
      const remoteHead = await git(['rev-parse', trackingRef]);
      if (localHead === remoteHead) return;

      const shortLocal = localHead.slice(0, 8);
      const shortRemote = remoteHead.slice(0, 8);

      if (runnerOwned && (await isRunnerBusy(runnerOwned))) {
        console.log(
          `[dev-runner-sync] ${trackingRef} updated (${shortLocal} -> ${shortRemote}), runner busy; deferring restart`,
        );
        return;
      }

      console.log(
        `[dev-runner-sync] ${trackingRef} updated (${shortLocal} -> ${shortRemote}); stopping runner and fast-forwarding`,
      );
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      if (runnerOwned) {
        intentionalStop = true;
        await stopRunnerChild(runnerOwned);
      }

      try {
        await git(['merge', '--ff-only', trackingRef]);
        console.log(`[dev-runner-sync] fast-forwarded to ${shortRemote}`);
      } catch (err) {
        console.error(
          `[dev-runner-sync] fast-forward failed (${err instanceof Error ? err.message : String(err)}); restarting runner on current HEAD`,
        );
      }
      spawnRunner();
    } catch (err) {
      console.error(
        `[dev-runner-sync] poll error: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      pollInFlight = false;
    }
  };

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(pollTimer);
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
    if (runnerOwned) {
      intentionalStop = true;
      await stopRunnerChild(runnerOwned);
    }
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  console.log(
    `[dev-runner-sync] tracking ${trackingRef} every ${opts.intervalSec}s (server=${opts.serverUrl})`,
  );
  spawnRunner();
  const pollTimer = setInterval(() => void pollOnce(), opts.intervalSec * 1000);
  pollTimer.unref?.();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(`[dev-runner-sync] error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
