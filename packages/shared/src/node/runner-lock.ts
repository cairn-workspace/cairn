/// <reference path="./proper-lockfile.d.ts" />
import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import lockfile from 'proper-lockfile';

const LOCK_FILE = 'runner.lock';
const LOCK_STALE_MS = 10_000;
const LOCK_OPTIONS = {
  realpath: false,
  stale: LOCK_STALE_MS,
  onCompromised: () => {},
};

function lockPath(home: string): string {
  return join(home, LOCK_FILE);
}

function isZombie(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch {
    return false;
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !isZombie(pid);
}

/**
 * Identifies one incarnation of a pid: a pid recycled by the OS after a crash or reboot has a
 * different token. Undefined where the platform offers no start time (Windows), which leaves the
 * pid-only check.
 */
function processStartToken(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const bootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
      return fields[19] === undefined ? undefined : `${bootId}:${fields[19]}`;
    }
    if (process.platform === 'darwin') {
      const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 2_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return started === '' ? undefined : started;
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface RunnerLockFile {
  readonly pid: number;
  readonly startToken?: string;
}

function readRunnerLockFile(home: string): RunnerLockFile | null {
  try {
    const parsed = JSON.parse(readFileSync(lockPath(home), 'utf8')) as {
      pid?: unknown;
      startToken?: unknown;
    };
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid)) return null;
    return typeof parsed.startToken === 'string'
      ? { pid: parsed.pid, startToken: parsed.startToken }
      : { pid: parsed.pid };
  } catch {
    return null;
  }
}

function holderIsRunning(holder: RunnerLockFile): boolean {
  if (!isAlive(holder.pid)) return false;
  if (holder.startToken === undefined) return true;
  const current = processStartToken(holder.pid);
  return current === undefined || current === holder.startToken;
}

function isLockError(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

function writeRunnerLockAtomic(home: string): void {
  const target = lockPath(home);
  const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
  const startToken = processStartToken(process.pid);
  writeFileSync(
    tmp,
    JSON.stringify({
      pid: process.pid,
      startedAt: Date.now(),
      ...(startToken !== undefined ? { startToken } : {}),
    }),
    { mode: 0o600 },
  );
  renameSync(tmp, target);
}

function waitForHolderPid(home: string): number {
  const deadline = Date.now() + 50;
  let pid = readRunnerLockPid(home);
  while (pid === null && Date.now() < deadline) {
    pid = readRunnerLockPid(home);
  }
  return pid ?? 0;
}

export function readRunnerLockPid(home: string): number | null {
  return readRunnerLockFile(home)?.pid ?? null;
}

/**
 * The pid of another live runner holding this home's lock, or null when the
 * home is free or the lock belongs to this process.
 */
export function runnerLockHeldByOther(home: string): number | null {
  const holder = readRunnerLockFile(home);
  return holder !== null && holder.pid !== process.pid && holderIsRunning(holder)
    ? holder.pid
    : null;
}

export type RunnerLockResult = { acquired: true } | { acquired: false; pid: number };

export function acquireRunnerLock(home: string): RunnerLockResult {
  const target = lockPath(home);
  try {
    lockfile.lockSync(target, LOCK_OPTIONS);
  } catch (error) {
    if (isLockError(error, 'ELOCKED')) {
      return { acquired: false, pid: waitForHolderPid(home) };
    }
    throw error;
  }
  const serving = runnerLockHeldByOther(home);
  if (serving !== null) {
    try {
      lockfile.unlockSync(target, { realpath: false });
    } catch (err) {
      console.warn('[runner-lock] failed to unlock contested lockfile', {
        target,
        err: err instanceof Error ? err.message : String(err),
      });
    }
    return { acquired: false, pid: serving };
  }
  try {
    writeRunnerLockAtomic(home);
  } catch (error) {
    try {
      lockfile.unlockSync(target, { realpath: false });
    } catch (unlockErr) {
      console.warn('[runner-lock] failed to unlock after write error', {
        target,
        err: unlockErr instanceof Error ? unlockErr.message : String(unlockErr),
      });
    }
    throw error;
  }
  return { acquired: true };
}

export interface RunnerLockWait {
  readonly timeoutMs: number;
  readonly pollMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

export async function acquireRunnerLockWaiting(
  home: string,
  wait: RunnerLockWait,
): Promise<RunnerLockResult> {
  const sleep = wait.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = wait.now ?? Date.now;
  const deadline = now() + wait.timeoutMs;
  for (;;) {
    const result = acquireRunnerLock(home);
    if (result.acquired || now() >= deadline) return result;
    await sleep(wait.pollMs ?? 500);
  }
}

export function releaseRunnerLock(home: string): void {
  if (readRunnerLockPid(home) !== process.pid) return;
  const target = lockPath(home);
  try {
    rmSync(target, { force: true });
  } catch (err) {
    console.warn('[runner-lock] failed to remove lock file', {
      target,
      err: err instanceof Error ? err.message : String(err),
    });
  }
  try {
    lockfile.unlockSync(target, { realpath: false });
  } catch (error) {
    if (!isLockError(error, 'ENOTACQUIRED') && !isLockError(error, 'ENOENT')) {
      throw error;
    }
  }
}

export function runnerAlreadyServingMessage(pid: number): string {
  return `another Cairn runner already serves this computer (pid ${pid}); this process will not start`;
}
