import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { LocalRepoUnreachableError, READONLY_EXPORT_MARKER } from '@cairn/shared';
import { protectedFolderReason } from '@cairn/shared/plain-folder-path';
import { gitPrim } from '../git.js';
import { daemonText } from '../machine-locale.js';

export const CONV_DIR_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9][A-Za-z0-9_-]{20})$/i;
export const SCRATCH_MARKER = '.cairn-scratch-session';
export const DEFAULT_UNPUSHED_RECLAIM_GRACE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DIRTY_RECLAIM_GRACE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ORPHAN_SWEEP_TTL_MS = 24 * 60 * 60 * 1000;
export const KEEP_LOG_DEDUP_MS = 60 * 60 * 1000;

export async function assertLocalRepoAccessible(cloneUrl: string): Promise<void> {
  if (!existsSync(cloneUrl)) {
    throw new LocalRepoUnreachableError(cloneUrl, 'not_found');
  }
  if (!statSync(cloneUrl).isDirectory()) {
    throw new LocalRepoUnreachableError(cloneUrl, 'not_directory');
  }
  if (protectedFolderReason(cloneUrl) !== null) {
    throw new LocalRepoUnreachableError(cloneUrl, 'protected_folder');
  }
  if (!(await gitPrim.isGitDir(cloneUrl))) {
    throw new LocalRepoUnreachableError(cloneUrl, 'not_git');
  }
}

export function isWorktreeDir(dir: string): boolean {
  const gitPath = join(dir, '.git');
  let stat: ReturnType<typeof statSync>;
  try {
    stat = statSync(gitPath);
  } catch {
    return false;
  }
  if (stat.isDirectory()) return true;
  const pointer = /^gitdir:\s*(.+?)\s*$/m.exec(readFileSync(gitPath, 'utf8'));
  return pointer?.[1] !== undefined && existsSync(resolve(dir, pointer[1]));
}

export function isProjectCloneDir(dir: string): boolean {
  return existsSync(join(dir, 'repo'));
}

export function isScratchDir(dir: string): boolean {
  return existsSync(join(dir, SCRATCH_MARKER)) && !isWorktreeDir(dir);
}

export function isReadonlyExportDir(dir: string): boolean {
  return existsSync(join(dir, READONLY_EXPORT_MARKER));
}

export function isBareish(dir: string): boolean {
  return existsSync(join(dir, 'HEAD'));
}

export function hasGitEntry(dir: string): boolean {
  return existsSync(join(dir, '.git'));
}

export function hasGitRepoOrBare(dir: string): boolean {
  return hasGitEntry(dir) || isBareish(dir);
}

export function resolveRepoMetadataDir(dir: string): string {
  const gitDir = join(dir, '.git');
  return existsSync(gitDir) ? gitDir : dir;
}

export function isValidRepoMetadataDir(metadata: string): boolean {
  return (
    realpathSync(metadata) === metadata &&
    lstatSync(metadata).isDirectory() &&
    existsSync(join(metadata, 'HEAD')) &&
    existsSync(join(metadata, 'objects'))
  );
}

export function baseRepoDirFromCommonGitDir(commonDir: string): string {
  return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
}

export async function lastWorkspaceActivity(dir: string): Promise<number> {
  let latest = 0;
  try {
    latest = statSync(dir).mtimeMs;
  } catch {
    return 0;
  }
  const head = await gitPrim.head(dir).catch(() => null);
  if (head !== null) {
    const r = await gitPrim.commitTime(dir, head).catch(() => null);
    if (r !== null) latest = Math.max(latest, r);
  }
  return latest;
}

const LOCAL_REASON_KEY = {
  not_found: 'daemon.workspace.local_reason.not_found',
  not_git: 'daemon.workspace.local_reason.not_git',
  not_absolute: 'daemon.workspace.local_reason.not_absolute',
  protected_folder: 'daemon.workspace.local_reason.protected_folder',
  not_directory: 'daemon.workspace.local_reason.not_directory',
} as const;

export function localRepoUnreachableMessage(
  machineName: string,
  err: LocalRepoUnreachableError,
): string {
  return daemonText('daemon.workspace.local_repo_unreachable', {
    machineName,
    repoPath: err.repoPath,
    reason: daemonText(LOCAL_REASON_KEY[err.reason]),
  });
}

export function repoLabel(cloneUrl: string): string {
  try {
    const path = new URL(cloneUrl).pathname.replace(/^\/+|(?<!\/)\/+$/g, '');
    const segments = path.split('/').filter(Boolean);
    if (segments[0] === 'git') segments.shift();
    return segments
      .slice(-2)
      .join('/')
      .replace(/\.git$/, '');
  } catch {
    return cloneUrl;
  }
}
