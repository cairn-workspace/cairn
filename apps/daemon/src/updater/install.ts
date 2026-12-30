import { accessSync, constants, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { dirname, join, resolve, win32 } from 'node:path';
import { isServerVersionNewer, isValidSemverVersion } from '@cairn/shared';
import { DAEMON_BUILD_RELEASE_VERSION } from '../machine/build-info.js';
import {
  isTransientFsLockError,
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

function isWindowsStylePath(candidate: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(candidate) || candidate.includes('\\');
}

function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  if (isWindowsStylePath(targetPath) || isWindowsStylePath(parentDir)) {
    const normalizedParent = win32
      .resolve(parentDir.replaceAll('/', '\\'))
      .replaceAll('\\', '/')
      .replace(/\/+$/, '')
      .toLowerCase();
    const normalizedTarget = win32
      .resolve(targetPath.replaceAll('/', '\\'))
      .replaceAll('\\', '/')
      .toLowerCase();
    return normalizedTarget.startsWith(`${normalizedParent}/`);
  }
  const normalizedParent = resolve(parentDir).replace(/\/+$/, '');
  const normalizedTarget = resolve(targetPath);
  return normalizedTarget.startsWith(`${normalizedParent}/`);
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
  const insideSlot = isPathInsideDir(opts.scriptPath, versionsDir);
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

function removeSlotBestEffort(
  slotPath: string,
  rmImpl: (path: string, options: { recursive: boolean; force: boolean }) => void,
): void {
  try {
    rmImpl(slotPath, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT' || code === 'ENOTEMPTY' || isTransientFsLockError(error)) return;
    throw error;
  }
}

export function pruneOldVersionSlots(
  cairnHome: string,
  opts: {
    keepVersions: ReadonlySet<string>;
    stagedAfterVersion: string;
    blocked: Readonly<Record<string, unknown>>;
    now?: number;
    statImpl?: (path: string) => { mtimeMs: number };
    rmImpl?: (path: string, options: { recursive: boolean; force: boolean }) => void;
  },
): void {
  const { versionsDir } = selfUpdatePaths(cairnHome);
  if (!existsSync(versionsDir)) return;
  const now = opts.now ?? Date.now();
  const statImpl = opts.statImpl ?? statSync;
  const rmImpl = opts.rmImpl ?? rmSync;
  for (const name of readdirSync(versionsDir)) {
    const slotPath = join(versionsDir, name);
    if (name.startsWith('.staging-')) {
      let mtimeMs: number;
      try {
        mtimeMs = statImpl(slotPath).mtimeMs;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === 'ENOENT' || isTransientFsLockError(error)) continue;
        throw error;
      }
      if (now - mtimeMs >= STALE_STAGING_DIR_MS) {
        removeSlotBestEffort(slotPath, rmImpl);
      }
      continue;
    }
    if (opts.keepVersions.has(name)) continue;
    const stagedForNextSwap =
      isValidSemverVersion(name) &&
      isServerVersionNewer(name, opts.stagedAfterVersion) &&
      opts.blocked[name] === undefined;
    if (!stagedForNextSwap) removeSlotBestEffort(slotPath, rmImpl);
  }
}
