import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export const PREFLIGHT_CONTROL_HINT =
  '[preflight] to check or stop this run use `node scripts/ops/preflight.mjs --status` / `--cancel` (only this worktree is touched)';

export function runStatePath(gitDir) {
  return join(gitDir, 'cairn-preflight-run.json');
}

function processStart(pid) {
  try {
    return execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function stdoutLogPath() {
  try {
    const target = readlinkSync('/proc/self/fd/1');
    return target.startsWith('/') && existsSync(target) ? target : null;
  } catch {
    return null;
  }
}

function writeState(gitDir, state) {
  const path = runStatePath(gitDir);
  writeFileSync(`${path}.${process.pid}.tmp`, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(`${path}.${process.pid}.tmp`, path);
}

export function readRunState(gitDir) {
  try {
    const parsed = JSON.parse(readFileSync(runStatePath(gitDir), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isRunAlive(state) {
  if (!state || state.state !== 'running' || !Number.isInteger(state.pid)) return false;
  return processStart(state.pid) !== null && processStart(state.pid) === state.pidStart;
}

export function describeRun(gitDir) {
  const state = readRunState(gitDir);
  if (!state) return { state: 'none', log: null };
  if (state.state === 'running' && !isRunAlive(state)) {
    return { ...state, state: 'red', exitCode: null, note: 'run died without reporting' };
  }
  return state;
}

export function recordRunStart(gitDir, { sha, log = stdoutLogPath() } = {}) {
  const base = {
    state: 'running',
    pid: process.pid,
    pidStart: processStart(process.pid),
    sha: sha ?? null,
    log,
    startedAt: new Date().toISOString(),
  };
  writeState(gitDir, base);
  process.on('exit', (code) => {
    writeState(gitDir, {
      ...base,
      state: code === 0 ? 'green' : 'red',
      exitCode: code,
      finishedAt: new Date().toISOString(),
    });
  });
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => process.exit(128));
  }
}

export function descendantsOf(rootPid) {
  const table = execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, ppid]) => Number.isInteger(pid) && Number.isInteger(ppid));
  const found = [];
  let frontier = [rootPid];
  while (frontier.length > 0) {
    const next = table.filter(([, ppid]) => frontier.includes(ppid)).map(([pid]) => pid);
    found.push(...next);
    frontier = next;
  }
  return found;
}

function signal(pid, name) {
  try {
    process.kill(pid, name);
  } catch {}
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function cancelRun(gitDir, { graceMs = 3000 } = {}) {
  const state = readRunState(gitDir);
  if (!state || !isRunAlive(state)) return { cancelled: false, pids: [] };
  const children = descendantsOf(state.pid);
  signal(state.pid, 'SIGKILL');
  for (const pid of children) signal(pid, 'SIGTERM');
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && children.some(alive)) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
  }
  for (const pid of children) if (alive(pid)) signal(pid, 'SIGKILL');
  writeState(gitDir, {
    ...state,
    state: 'red',
    exitCode: null,
    cancelled: true,
    finishedAt: new Date().toISOString(),
  });
  return { cancelled: true, pids: [state.pid, ...children] };
}

export function formatRunStatus(run) {
  const log = run.log ? ` log: ${run.log}` : ' log: (stdout was not redirected to a file)';
  const detail = run.cancelled ? ' (cancelled)' : run.note ? ` (${run.note})` : '';
  return `[preflight] ${run.state}${detail}${run.sha ? ` sha: ${run.sha.slice(0, 9)}` : ''}${run.state === 'none' ? '' : log}`;
}
