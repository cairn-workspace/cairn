import { accessSync, constants, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isServerVersionNewer, isValidSemverVersion } from '@cairn/shared';
import { DAEMON_BUILD_RELEASE_VERSION } from '../build-info.js';
import {
  type RunnerInstallClassification,
  readSelfUpdateState,
  type SelfUpdateDiskState,
  selfUpdatePaths,
  updateSelfUpdateState,
} from './state.js';

export function readRunnerReleaseVersion(
  env: NodeJS.ProcessEnv = process.env,
  fallbackVersion: string | null = DAEMON_BUILD_RELEASE_VERSION,
): string | null {
  const fromEnv = env.CAIRN_RUNNER_RELEASE_VERSION?.trim();
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  if (fallbackVersion !== null && fallbackVersion !== '' && fallbackVersion !== '0.0.0') {
    return fallbackVersion;
  }
  return null;
}

function defaultWritableCheck(dirPath: string): boolean {
  let probe = resolve(dirPath);
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) return false;
    probe = parent;
  }
  try {
    accessSync(probe, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

export function classifyRunnerInstall(opts: {
  cairnHome: string;
  scriptPath: string;
  env?: NodeJS.ProcessEnv;
  isWritable?: (path: string) => boolean;
}): RunnerInstallClassification {
  const env = opts.env ?? process.env;
  const normalizedScript = opts.scriptPath.replaceAll('\\', '/');
  if (
    env.CAIRN_DESKTOP_BUNDLED === '1' ||
    normalizedScript.includes('.app/Contents/') ||
    normalizedScript.toLowerCase().includes('/resources/runner/')
  ) {
    return { supported: false, reason: 'desktop-bundled' };
  }
  if (env.CAIRN_DOCKER === '1' || env.container === 'docker' || existsSync('/.dockerenv')) {
    return { supported: false, reason: 'docker' };
  }
  if (
    normalizedScript.startsWith('/opt/homebrew/') ||
    normalizedScript.startsWith('/home/linuxbrew/.linuxbrew/') ||
    normalizedScript.includes('/Cellar/') ||
    normalizedScript.includes('/homebrew/')
  ) {
    return { supported: false, reason: 'homebrew' };
  }
  if (
    env.VITEST !== undefined ||
    env.NODE_ENV === 'test' ||
    normalizedScript.includes('/vitest/') ||
    normalizedScript.endsWith('.ts') ||
    normalizedScript.includes('/apps/daemon/src/')
  ) {
    return { supported: false, reason: 'development' };
  }
  const { versionsDir } = selfUpdatePaths(opts.cairnHome);
  const checkWritable = opts.isWritable ?? defaultWritableCheck;
  if (env.CAIRN_RUNNER_READ_ONLY === '1') {
    return { supported: false, reason: 'read-only' };
  }
  const insideSlot = resolve(opts.scriptPath).startsWith(`${resolve(versionsDir)}/`);
  const scriptParent = dirname(opts.scriptPath);
  const canWrite =
    checkWritable(versionsDir) &&
    (insideSlot || env.CAIRN_SELF_UPDATE_WRITABLE === '1' || checkWritable(scriptParent));
  if (!canWrite) {
    const npmGlobalInstall = /(^|\/)node_modules\/@xiechimon\/cairn-cli\//.test(normalizedScript);
    if (npmGlobalInstall && checkWritable(versionsDir)) return { supported: true, reason: null };
    return { supported: false, reason: 'read-only' };
  }
  return { supported: true, reason: null };
}

export function syncBaseBinaryOverride(
  cairnHome: string,
  baseReleaseVersion: string | null,
): SelfUpdateDiskState {
  const state = readSelfUpdateState(cairnHome);
  if (baseReleaseVersion === null || state.activeVersion === null) return state;
  if (
    baseReleaseVersion === state.activeVersion ||
    isServerVersionNewer(baseReleaseVersion, state.activeVersion)
  ) {
    const keepPending =
      state.pending !== null && isServerVersionNewer(state.pending, baseReleaseVersion)
        ? state.pending
        : null;
    return updateSelfUpdateState(cairnHome, (latest) => ({
      ...latest,
      activeVersion: null,
      pending: keepPending,
      notice: null,
    }));
  }
  return state;
}

export function resolveSlotEntryPath(slotDir: string): string | null {
  const nested = join(slotDir, 'dist', 'cli.mjs');
  if (existsSync(nested)) return nested;
  const flat = join(slotDir, 'cli.mjs');
  if (existsSync(flat)) return flat;
  return null;
}

const STALE_STAGING_DIR_MS = 60 * 60_000;

export function pruneOldVersionSlots(
  cairnHome: string,
  opts: {
    keepVersions: ReadonlySet<string>;
    stagedAfterVersion: string;
    blocked: Readonly<Record<string, unknown>>;
    now?: number;
  },
): void {
  const { versionsDir } = selfUpdatePaths(cairnHome);
  if (!existsSync(versionsDir)) return;
  const now = opts.now ?? Date.now();
  for (const name of readdirSync(versionsDir)) {
    const slotPath = join(versionsDir, name);
    if (name.startsWith('.staging-')) {
      if (now - statSync(slotPath).mtimeMs >= STALE_STAGING_DIR_MS) {
        rmSync(slotPath, { recursive: true, force: true });
      }
      continue;
    }
    if (opts.keepVersions.has(name)) continue;
    const stagedForNextSwap =
      isValidSemverVersion(name) &&
      isServerVersionNewer(name, opts.stagedAfterVersion) &&
      opts.blocked[name] === undefined;
    if (!stagedForNextSwap) rmSync(slotPath, { recursive: true, force: true });
  }
}

export function isRunnerWorkIdle(opts: {
  inFlightSteps: number;
  pendingUploads: ReadonlyArray<{ state: string; stepId: string }>;
  strandedAttempts: ReadonlyMap<string, number>;
  maxStrandedAttempts: number;
  activeAntigravityVerifies: number;
  activeComputerCalls: number;
  activeScreens: number;
}): boolean {
  if (opts.inFlightSteps > 0) return false;
  if (opts.activeAntigravityVerifies > 0) return false;
  if (opts.activeComputerCalls > 0) return false;
  if (opts.activeScreens > 0) return false;
  for (const entry of opts.pendingUploads) {
    if (entry.state !== 'awaiting-upload') continue;
    const attempts = opts.strandedAttempts.get(entry.stepId) ?? 0;
    if (attempts <= opts.maxStrandedAttempts) return false;
  }
  return true;
}
