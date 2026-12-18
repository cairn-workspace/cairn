/// <reference path="./proper-lockfile.d.ts" />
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
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), { mode: 0o600 });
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
  try {
    const parsed = JSON.parse(readFileSync(lockPath(home), 'utf8')) as { pid?: unknown };
    return typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) ? parsed.pid : null;
  } catch {
    return null;
  }
}

/**
 * The pid of another live runner holding this home's lock, or null when the
 * home is free or the lock belongs to this process.
 */
export function runnerLockHeldByOther(home: string): number | null {
  const pid = readRunnerLockPid(home);
  return pid !== null && pid !== process.pid && isAlive(pid) ? pid : null;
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
    } catch {}
    return { acquired: false, pid: serving };
  }
  try {
    writeRunnerLockAtomic(home);
  } catch (error) {
    try {
      lockfile.unlockSync(target, { realpath: false });
    } catch {}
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
  } catch {}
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
