import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { selfUpdatePaths, writeJson0600 } from './state.js';

export const CAIRN_RUNNER_PID_ENV = 'CAIRN_RUNNER_PID';

export type ProcessParentLookup = (pid: number) => number | null;

export type RunnerEscapeCheck =
  | {
      insideRunner: true;
      matchedPid: number;
      via: 'env' | 'ancestor';
      targetPids: number[];
    }
  | {
      insideRunner: false;
      targetPids: number[];
    };

export interface DeferredSwapRequest {
  requestedAt: number;
  reason: string;
  targetVersion: string | null;
  callerPid: number;
  matchedRunnerPid: number;
  via: 'env' | 'ancestor';
}

export interface EscapeCheckOptions {
  callerPid?: number;
  env?: NodeJS.ProcessEnv;
  readParentPid?: ProcessParentLookup;
}

function parsePositivePid(raw: unknown): number | null {
  if (typeof raw === 'number') {
    return Number.isInteger(raw) && raw > 1 ? raw : null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed > 1 ? parsed : null;
  }
  return null;
}

export function defaultParentPidLookup(pid: number): number | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen < 0) return null;
      const fields = stat
        .slice(closeParen + 1)
        .trim()
        .split(/\s+/);
      return parsePositivePid(fields[1]);
    } catch {
      return null;
    }
  }
  if (process.platform === 'darwin' || process.platform === 'freebsd') {
    try {
      const out = execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 1_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return parsePositivePid(out);
    } catch {
      return null;
    }
  }
  return null;
}

export function collectAncestorPids(
  startPid: number,
  readParentPid: ProcessParentLookup = defaultParentPidLookup,
  maxDepth = 64,
): number[] {
  const ancestors: number[] = [];
  const visited = new Set<number>([startPid]);
  let current = startPid;
  for (let depth = 0; depth < maxDepth; depth++) {
    const parent = readParentPid(current);
    if (parent === null || parent <= 1 || visited.has(parent)) break;
    visited.add(parent);
    ancestors.push(parent);
    current = parent;
  }
  return ancestors;
}

export function detectSelfUpgradeEscape(opts: {
  targetPids: readonly (number | null | undefined)[];
  callerPid?: number;
  env?: NodeJS.ProcessEnv;
  readParentPid?: ProcessParentLookup;
}): RunnerEscapeCheck {
  const targetSet = new Set<number>();
  for (const candidate of opts.targetPids) {
    const valid = parsePositivePid(candidate);
    if (valid !== null) targetSet.add(valid);
  }
  const targetPids = [...targetSet];
  if (targetPids.length === 0) {
    return { insideRunner: false, targetPids };
  }

  const envPid = parsePositivePid((opts.env ?? process.env)[CAIRN_RUNNER_PID_ENV]);
  if (envPid !== null && targetSet.has(envPid)) {
    return { insideRunner: true, matchedPid: envPid, via: 'env', targetPids };
  }

  const callerPid = opts.callerPid ?? process.pid;
  if (targetSet.has(callerPid)) {
    return { insideRunner: true, matchedPid: callerPid, via: 'ancestor', targetPids };
  }
  const ancestors = collectAncestorPids(callerPid, opts.readParentPid);
  for (const ancestor of ancestors) {
    if (targetSet.has(ancestor)) {
      return { insideRunner: true, matchedPid: ancestor, via: 'ancestor', targetPids };
    }
  }
  return { insideRunner: false, targetPids };
}

export function deferredSwapMarkerPath(cairnHome: string): string {
  return join(selfUpdatePaths(cairnHome).root, 'deferred-swap.json');
}

export function writeDeferredSwapRequest(
  cairnHome: string,
  request: DeferredSwapRequest,
): DeferredSwapRequest {
  writeJson0600(deferredSwapMarkerPath(cairnHome), request);
  return request;
}

export function readDeferredSwapRequest(cairnHome: string): DeferredSwapRequest | null {
  const path = deferredSwapMarkerPath(cairnHome);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<DeferredSwapRequest>;
    if (
      typeof raw.requestedAt !== 'number' ||
      typeof raw.reason !== 'string' ||
      typeof raw.callerPid !== 'number' ||
      typeof raw.matchedRunnerPid !== 'number' ||
      (raw.via !== 'env' && raw.via !== 'ancestor')
    ) {
      return null;
    }
    return {
      requestedAt: raw.requestedAt,
      reason: raw.reason,
      targetVersion: typeof raw.targetVersion === 'string' ? raw.targetVersion : null,
      callerPid: raw.callerPid,
      matchedRunnerPid: raw.matchedRunnerPid,
      via: raw.via,
    };
  } catch {
    return null;
  }
}

export function clearDeferredSwapRequest(cairnHome: string): void {
  rmSync(deferredSwapMarkerPath(cairnHome), { force: true });
}
