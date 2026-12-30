import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { ENV_VARS } from '@cairn/shared';
import { nodeExecPath } from '@cairn/shared/node-exec-path';

export const BOOTSTRAP_PROTOCOL = 1;
export const BOOTSTRAP_HANDOFF_EXIT_CODE = 76;
export const BOOTSTRAP_INTERNAL_ERROR_EXIT_CODE = 77;
export const BOOTSTRAP_CONFIRM_DEADLINE_MS = 180_000;
export const BOOTSTRAP_KILL_GRACE_MS = 5_000;
export const BOOTSTRAP_ENV = {
  role: 'CAIRN_BOOTSTRAP_ROLE',
  attempt: 'CAIRN_BOOTSTRAP_ATTEMPT',
  id: 'CAIRN_BOOTSTRAP_ID',
  baseEntry: 'CAIRN_BOOTSTRAP_BASE_ENTRY',
  baseVersion: 'CAIRN_BOOTSTRAP_BASE_VERSION',
} as const;
export const BOOTSTRAP_SUPERVISOR_ROLE = 'supervisor';

export const WATCH_INTERVAL_MS = 250;
export const WATCH_STALL_MS = 2_000;
const PROBE_TIMEOUT_MS = 10_000;
const SAFE_VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;

export interface ShimState {
  confirmed: string | null;
  blocked: Record<string, { at: number; reason: string }>;
}

export type BootstrapChoice = { id: 'base' } | { id: string; entry: string };

function shimPaths(cairnHome: string) {
  const root = join(cairnHome, 'self-update');
  return {
    root,
    versionsDir: join(root, 'versions'),
    stateFile: join(root, 'state.json'),
    shimFile: join(root, 'bootstrap.json'),
    confirmFile: join(root, 'bootstrap-healthy.json'),
  };
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, 'utf8'));
    return raw !== null && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function versionOrNull(value: unknown): string | null {
  return typeof value === 'string' && SAFE_VERSION.test(value) ? value : null;
}

export function readShimState(cairnHome: string): ShimState {
  const raw = readJson(shimPaths(cairnHome).shimFile);
  const blocked: ShimState['blocked'] = {};
  const rawBlocked = raw?.blocked;
  if (rawBlocked !== null && typeof rawBlocked === 'object' && !Array.isArray(rawBlocked)) {
    for (const [version, entry] of Object.entries(rawBlocked)) {
      const rec = entry as { at?: unknown; reason?: unknown } | null;
      if (rec !== null && typeof rec.at === 'number' && typeof rec.reason === 'string') {
        blocked[version] = { at: rec.at, reason: rec.reason };
      }
    }
  }
  return { confirmed: versionOrNull(raw?.confirmed), blocked };
}

function writeShimState(cairnHome: string, state: ShimState): void {
  const { root, shimFile } = shimPaths(cairnHome);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tempPath = `${shimFile}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(tempPath, shimFile);
}

export function writeBootstrapConfirmation(cairnHome: string, attemptId: string): void {
  const { root, confirmFile } = shimPaths(cairnHome);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const tempPath = `${confirmFile}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify({ attemptId, at: Date.now() })}\n`, { mode: 0o600 });
  renameSync(tempPath, confirmFile);
}

function bootstrapConfirmedFor(cairnHome: string, attemptId: string): boolean {
  return readJson(shimPaths(cairnHome).confirmFile)?.attemptId === attemptId;
}

function slotSpeaksBootstrapProtocol(entry: string): boolean {
  try {
    const out = execFileSync(nodeExecPath(), nodeSpawnArgv(entry, ['--bootstrap-protocol']), {
      encoding: 'utf8',
      timeout: PROBE_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: { ...process.env, CAIRN_SELF_UPDATE_CHILD: '1' },
    });
    return out.trim() === String(BOOTSTRAP_PROTOCOL);
  } catch {
    return false;
  }
}

function slotBootstrapEntry(slotDir: string): string | null {
  for (const candidate of [join(slotDir, 'dist', 'cli.mjs'), join(slotDir, 'cli.mjs')]) {
    if (existsSync(candidate)) return slotSpeaksBootstrapProtocol(candidate) ? candidate : null;
  }
  return null;
}

export function chooseBootstrap(cairnHome: string): BootstrapChoice {
  const { versionsDir, stateFile } = shimPaths(cairnHome);
  const disk = readJson(stateFile);
  const stateBlocked = disk?.blocked;
  const shimBlocked = readShimState(cairnHome).blocked;
  for (const version of [versionOrNull(disk?.pending), versionOrNull(disk?.activeVersion)]) {
    if (version === null || shimBlocked[version] !== undefined) continue;
    if (
      stateBlocked !== null &&
      typeof stateBlocked === 'object' &&
      Object.hasOwn(stateBlocked, version)
    ) {
      continue;
    }
    const entry = slotBootstrapEntry(join(versionsDir, version));
    if (entry !== null) return { id: version, entry };
  }
  return { id: 'base' };
}

export function bootstrapSlotsToKeep(cairnHome: string): string[] {
  const { confirmed } = readShimState(cairnHome);
  return confirmed === null ? [] : [confirmed];
}

function blockBootstrap(cairnHome: string, version: string, reason: string, at: number): void {
  const state = readShimState(cairnHome);
  writeShimState(cairnHome, {
    confirmed: state.confirmed === version ? null : state.confirmed,
    blocked: { ...state.blocked, [version]: { at, reason } },
  });
}

function dropBlocksForRemovedSlots(cairnHome: string): void {
  const state = readShimState(cairnHome);
  const { versionsDir } = shimPaths(cairnHome);
  const kept = Object.entries(state.blocked).filter(([v]) => existsSync(join(versionsDir, v)));
  if (kept.length === Object.keys(state.blocked).length) return;
  writeShimState(cairnHome, { ...state, blocked: Object.fromEntries(kept) });
}

function nodeSpawnArgv(entryPath: string, argv: readonly string[]): string[] {
  return entryPath.endsWith('.ts') ? ['--import', 'tsx', entryPath, ...argv] : [entryPath, ...argv];
}

interface SupervisorResult {
  code: number | null;
  spawnError: boolean;
  timedOut: boolean;
}

export async function runBootstrapShim(opts: {
  cairnHome: string;
  baseEntryPath: string;
  baseReleaseVersion: string | null;
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  runBuiltin: () => Promise<number>;
  confirmDeadlineMs?: number;
  killGraceMs?: number;
  now?: () => number;
  monotonicNow?: () => number;
}): Promise<number> {
  const now = opts.now ?? Date.now;
  const monotonicNow = opts.monotonicNow ?? (() => performance.now());
  const deadlineMs = opts.confirmDeadlineMs ?? BOOTSTRAP_CONFIRM_DEADLINE_MS;
  const graceMs = opts.killGraceMs ?? BOOTSTRAP_KILL_GRACE_MS;

  let stopping = false;
  let active: ReturnType<typeof spawn> | null = null;
  const forwardStop = (signal: NodeJS.Signals) => {
    stopping = true;
    active?.kill(signal);
  };
  const onTerm = () => forwardStop('SIGTERM');
  const onInt = () => forwardStop('SIGINT');
  process.on('SIGTERM', onTerm);
  process.on('SIGINT', onInt);

  let skipSlot = false;
  try {
    while (!stopping) {
      dropBlocksForRemovedSlots(opts.cairnHome);
      const choice = skipSlot ? ({ id: 'base' } as const) : chooseBootstrap(opts.cairnHome);
      skipSlot = false;
      if (!('entry' in choice)) {
        const code = await opts.runBuiltin();
        if (code === BOOTSTRAP_HANDOFF_EXIT_CODE) continue;
        return code;
      }

      const probation = readShimState(opts.cairnHome).confirmed !== choice.id;
      const attemptId = randomUUID();
      rmSync(shimPaths(opts.cairnHome).confirmFile, { force: true });
      const result = await new Promise<SupervisorResult>((resolveExit) => {
        let settled = false;
        let timedOut = false;
        let observedMs = 0;
        let lastTickAt = monotonicNow();
        const finish = (outcome: Omit<SupervisorResult, 'timedOut'>) => {
          if (settled) return;
          settled = true;
          clearInterval(watchTimer);
          resolveExit({ ...outcome, timedOut });
        };
        const child = spawn(nodeExecPath(), nodeSpawnArgv(choice.entry, opts.argv), {
          stdio: 'inherit',
          env: {
            ...opts.env,
            [ENV_VARS.home]: opts.cairnHome,
            [ENV_VARS.parentPid]: String(process.pid),
            [BOOTSTRAP_ENV.role]: BOOTSTRAP_SUPERVISOR_ROLE,
            [BOOTSTRAP_ENV.attempt]: attemptId,
            [BOOTSTRAP_ENV.id]: choice.id,
            [BOOTSTRAP_ENV.baseEntry]: opts.baseEntryPath,
            [BOOTSTRAP_ENV.baseVersion]: opts.baseReleaseVersion ?? '',
          },
        });
        active = child;
        const watchTimer = setInterval(() => {
          const tickAt = monotonicNow();
          const gap = tickAt - lastTickAt;
          lastTickAt = tickAt;
          if (gap <= WATCH_STALL_MS) observedMs += gap;
          if (timedOut || bootstrapConfirmedFor(opts.cairnHome, attemptId)) {
            clearInterval(watchTimer);
            return;
          }
          if (observedMs >= deadlineMs) {
            timedOut = true;
            clearInterval(watchTimer);
            child.kill('SIGTERM');
            setTimeout(() => child.kill('SIGKILL'), graceMs).unref?.();
          }
        }, WATCH_INTERVAL_MS);
        watchTimer.unref?.();
        child.on('exit', (code) => finish({ code, spawnError: false }));
        child.on('error', () => finish({ code: null, spawnError: true }));
      });
      active = null;

      if (stopping) return 0;
      if (result.spawnError) {
        skipSlot = true;
        continue;
      }
      const confirmed = bootstrapConfirmedFor(opts.cairnHome, attemptId);
      if (confirmed && probation) {
        writeShimState(opts.cairnHome, { ...readShimState(opts.cairnHome), confirmed: choice.id });
      }
      if (result.code === BOOTSTRAP_HANDOFF_EXIT_CODE) continue;
      if (result.code === BOOTSTRAP_INTERNAL_ERROR_EXIT_CODE || (!confirmed && result.code !== 0)) {
        const reason = result.timedOut
          ? 'bootstrap did not confirm before its deadline'
          : result.code === BOOTSTRAP_INTERNAL_ERROR_EXIT_CODE
            ? 'bootstrap reported an internal error'
            : `bootstrap exited with code ${result.code ?? 'signal'} before confirming`;
        blockBootstrap(opts.cairnHome, choice.id, reason, now());
        continue;
      }
      return result.code ?? 1;
    }
    return 0;
  } finally {
    process.off('SIGTERM', onTerm);
    process.off('SIGINT', onInt);
  }
}
