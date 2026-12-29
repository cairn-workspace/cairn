import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BoundGitCredentials,
  BRIEF_MARKER_BEGIN,
  BRIEF_RECONCILE_FILENAMES,
  type CommitIdentity,
  isMissingCommandHookNote,
  missingSetupCommand,
  ReadOnlyWorkspaceError,
  WORKSPACE_MARKERS,
  type WorkspaceHookNoteData,
} from '@cairn/shared';
import { gitPrim } from '../git.js';
import type { DaemonLogger } from '../log.js';
import { hydrateWorktreeDeps } from '../workspace-deps-template.js';
import {
  runWorkspaceHook,
  WorkspaceHookError,
  workspaceHookErrorMessage,
} from '../workspace-hooks.js';
import { copyWorktreeIncludes, linkSharedDirectories } from '../workspace-include.js';
import { hasGitEntry, isBareish, isReadonlyExportDir } from './paths.js';
import { removeStaleWorktree } from './reclaim.js';

const SETUP_DRIFT_FILE = WORKSPACE_MARKERS.setupDriftFile;
const EXCLUDED_PATHS_FILE = WORKSPACE_MARKERS.excludedPathsFile;

type PathFingerprints = Record<string, string>;

export interface WorkspaceEnvHooksContext {
  logger: DaemonLogger;
  hookTimeoutMs: number;
}

function isDanglingLink(full: string): boolean {
  try {
    return lstatSync(full).isSymbolicLink();
  } catch {
    return false;
  }
}

async function worktreeFingerprint(cwd: string, path: string): Promise<string> {
  const full = join(cwd, path);
  if (!existsSync(full) && !isDanglingLink(full)) return 'absent';
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) return `link:${readlinkSync(full)}`;
  if (stat.isDirectory()) {
    const head = hasGitEntry(full) ? await gitPrim.head(full) : null;
    return `dir:${head ?? 'none'}`;
  }
  const executable = (stat.mode & 0o111) !== 0 ? 'x' : '-';
  return `file:${executable}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
}

async function fingerprintsOf(cwd: string, paths: readonly string[]): Promise<PathFingerprints> {
  const index = await gitPrim.indexEntries(cwd, paths);
  const entries = await Promise.all(
    paths.map(
      async (path) =>
        [
          path,
          `${await worktreeFingerprint(cwd, path)}|index:${index.get(path) ?? 'absent'}`,
        ] as const,
    ),
  );
  return Object.fromEntries(entries);
}

function readExcludedPaths(file: string): string[] {
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

function isExcludedPath(path: string, excluded: readonly string[]): boolean {
  return excluded.some((entry) => path === entry || path.startsWith(`${entry}/`));
}

function readSetupDrift(file: string): PathFingerprints {
  if (!existsSync(file)) return {};
  const parsed: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return Object.fromEntries(
    Object.entries(parsed).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
}

async function recordExcludedPaths(cwd: string, paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  const file = await gitPrim.gitPath(cwd, EXCLUDED_PATHS_FILE);
  const merged = new Set([...readExcludedPaths(file), ...paths]);
  writeFileSync(file, JSON.stringify([...merged]));
}

async function recordingSetupDrift<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  const before = await fingerprintsOf(cwd, await gitPrim.dirtyPaths(cwd));
  try {
    return await run();
  } finally {
    if (existsSync(cwd)) {
      const after = await fingerprintsOf(cwd, await gitPrim.dirtyPaths(cwd));
      const file = await gitPrim.gitPath(cwd, SETUP_DRIFT_FILE);
      const drift = readSetupDrift(file);
      for (const path of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (before[path] === after[path]) continue;
        const agentOwned = before[path] !== undefined && drift[path] !== before[path];
        const now = after[path];
        if (now === undefined || agentOwned) delete drift[path];
        else drift[path] = now;
      }
      writeFileSync(file, JSON.stringify(drift));
    }
  }
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof Error && reason.name === 'AbortError') throw reason;
  const message =
    reason instanceof Error && reason.message !== ''
      ? `workspace setup aborted: ${reason.message}`
      : typeof reason === 'string' && reason !== ''
        ? `workspace setup aborted: ${reason}`
        : 'workspace setup aborted';
  throw Object.assign(new Error(message, reason !== undefined ? { cause: reason } : undefined), {
    name: 'AbortError',
  });
}

export async function applyWorktreeEnvAndIncludes(
  logger: DaemonLogger,
  opts: {
    sourceDir: string;
    convDir: string;
    workspacesRoot: string;
    projectId: string;
    sharedDirectories?: readonly string[];
    signal?: AbortSignal;
    onBeforeDependencies?: () => void;
  },
): Promise<{ copiedIncludeFiles: string[]; linkedSharedDirectories: string[] }> {
  const {
    sourceDir,
    convDir,
    workspacesRoot,
    projectId,
    sharedDirectories,
    signal,
    onBeforeDependencies,
  } = opts;
  throwIfAborted(signal);
  const sourceIsBare = isBareish(sourceDir) && !hasGitEntry(sourceDir);
  const includeFileDir = existsSync(join(convDir, WORKSPACE_MARKERS.worktreeInclude))
    ? convDir
    : sourceDir;
  const copiedIncludeFiles = sourceIsBare
    ? []
    : copyWorktreeIncludes({
        sourceDir,
        targetDir: convDir,
        includeFileDir,
      });
  if (copiedIncludeFiles.length > 0) {
    logger.workspace(`Copied ${copiedIncludeFiles.length} .worktreeinclude file(s) into worktree`);
  }
  throwIfAborted(signal);
  const linkedSharedDirectories =
    !sourceIsBare && sharedDirectories && sharedDirectories.length > 0
      ? linkSharedDirectories({
          sourceDir,
          targetDir: convDir,
          directories: sharedDirectories,
        })
      : [];
  throwIfAborted(signal);
  onBeforeDependencies?.();
  if (process.env.CAIRN_DISABLE_DEPS_TEMPLATE !== '1') {
    const depResult = await hydrateWorktreeDeps({
      workspacesRoot,
      projectId,
      worktreeDir: convDir,
      ...(signal !== undefined ? { signal } : {}),
    }).catch((error: unknown) => {
      if (signal?.aborted || isAbortError(error)) throw error;
      return { hydrated: false, strategy: 'skipped' as const };
    });
    if (depResult.hydrated) {
      logger.workspace(`Hydrated worktree dependencies via ${depResult.strategy}`);
    }
  }
  throwIfAborted(signal);
  if (linkedSharedDirectories.length > 0) {
    logger.workspace(`Linked shared directories: ${linkedSharedDirectories.join(', ')}`);
  }
  await recordExcludedPaths(convDir, [...copiedIncludeFiles, ...linkedSharedDirectories]);
  return { copiedIncludeFiles, linkedSharedDirectories };
}

export async function runWorkspaceHookStage(
  ctx: WorkspaceEnvHooksContext,
  cwd: string,
  name: 'setup' | 'resume',
  credentials: BoundGitCredentials | null,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<WorkspaceHookNoteData[]> {
  throwIfAborted(signal);
  try {
    const note = await recordingSetupDrift(cwd, () =>
      runWorkspaceHook({
        cwd,
        name,
        credentials,
        env,
        timeoutMs: ctx.hookTimeoutMs,
        ...(signal !== undefined ? { signal } : {}),
        log: (line) => ctx.logger.workspace(line),
      }),
    );
    return note === null ? [] : [note];
  } catch (err) {
    if (signal?.aborted || isAbortError(err)) {
      throw err;
    }
    if (err instanceof WorkspaceHookError) {
      if (name === 'resume') {
        ctx.logger.workspace(`resume hook failed (non-fatal, continuing): ${err.message}`);
        return [err.note];
      }
      if (isMissingCommandHookNote(err.note)) {
        const missing = missingSetupCommand(err.note.output);
        ctx.logger.workspace(
          `setup hook failed due to missing command (${missing ?? `exit ${err.note.exitCode ?? 'unknown'}`}); keeping worktree and handing output to agent session`,
        );
        return [err.note];
      }
      try {
        await removeStaleWorktree(cwd);
      } catch (cleanupErr) {
        const detail = cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr);
        ctx.logger.workspace(`failed to remove stale worktree after setup hook error: ${detail}`);
      }
      throw new Error(workspaceHookErrorMessage(err.note), { cause: err });
    }
    throw err;
  }
}

export async function commitWorktreeAll(
  ctx: WorkspaceEnvHooksContext,
  cwd: string,
  message: string,
  identity: CommitIdentity,
): Promise<{ committed: boolean; head: string | null; setupDrift: string[] }> {
  if (isReadonlyExportDir(cwd)) throw new ReadOnlyWorkspaceError(cwd);
  const driftFile = await gitPrim.gitPath(cwd, SETUP_DRIFT_FILE);
  const drift = readSetupDrift(driftFile);
  const dirty = await gitPrim.dirtyPaths(cwd);
  const current = await fingerprintsOf(cwd, dirty);
  const setupDrift = dirty.filter(
    (path) => drift[path] !== undefined && drift[path] === current[path],
  );
  const driftSet = new Set(setupDrift);
  const excluded = readExcludedPaths(await gitPrim.gitPath(cwd, EXCLUDED_PATHS_FILE));
  await gitPrim.addPaths(
    cwd,
    dirty.filter((path) => !driftSet.has(path) && !isExcludedPath(path, excluded)),
  );
  await gitPrim.unstagePaths(cwd, setupDrift);
  writeFileSync(driftFile, JSON.stringify(await fingerprintsOf(cwd, setupDrift)));
  for (const path of setupDrift) {
    ctx.logger.workspace(`workspace setup drift left out of the commit: ${path}`);
  }
  const leaked = await gitPrim.stagedPathsContaining(cwd, BRIEF_MARKER_BEGIN, [
    ...BRIEF_RECONCILE_FILENAMES,
  ]);
  for (const path of leaked) {
    await gitPrim.unstagePath(cwd, path);
    ctx.logger.workspace(`brief marker dropped from commit: ${path}`);
  }
  const committed = await gitPrim.commit(cwd, message, identity, ctx.hookTimeoutMs);
  const head = await gitPrim.head(cwd);
  return { committed, head, setupDrift };
}

export async function mergeWorktreeDefaultBranch(
  ctx: WorkspaceEnvHooksContext,
  cwd: string,
  defaultBranch: string,
  credentials: BoundGitCredentials | null,
  env?: NodeJS.ProcessEnv,
): Promise<{ output: string }> {
  const driftFile = await gitPrim.gitPath(cwd, SETUP_DRIFT_FILE);
  const drift = readSetupDrift(driftFile);
  const recorded = Object.keys(drift);
  const current = await fingerprintsOf(cwd, recorded);
  const setupDrift = recorded.filter((path) => drift[path] === current[path]);
  if (setupDrift.length === 0) {
    return { output: await gitPrim.mergeNoEdit(cwd, `origin/${defaultBranch}`) };
  }
  await gitPrim.resetPathsToHead(cwd, setupDrift);
  writeFileSync(driftFile, JSON.stringify({}));
  ctx.logger.workspace(`setup drift reset before merge: ${setupDrift.join(', ')}`);
  const output = await gitPrim.mergeNoEdit(cwd, `origin/${defaultBranch}`);
  try {
    await recordingSetupDrift(cwd, () =>
      runWorkspaceHook({
        cwd,
        name: 'setup',
        credentials,
        env,
        timeoutMs: ctx.hookTimeoutMs,
        log: (line) => ctx.logger.workspace(line),
      }),
    );
  } catch (err) {
    if (err instanceof WorkspaceHookError) {
      throw new Error(workspaceHookErrorMessage(err.note), { cause: err });
    }
    throw err;
  }
  return { output };
}
