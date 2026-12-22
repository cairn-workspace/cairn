import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import {
  type BoundGitCredentials,
  BRIEF_MARKER_BEGIN,
  BRIEF_RECONCILE_FILENAMES,
  type CommitIdentity,
  conversationBranch,
  type GitCredentialSource,
  isMissingCommandHookNote,
  LocalRepoUnreachableError,
  missingSetupCommand,
  ORPHAN_WORKTREE_TTL_MS,
  type OrphanCleanupInput,
  type PreparedWorkspace,
  type PushPublication,
  READONLY_EXPORT_MARKER,
  RETRY_PARKED_MARK,
  ReadOnlyWorkspaceError,
  RemoteBranchDivergedError,
  WORKSPACE_HOOK_TIMEOUT_MS,
  type WorkspaceHookNoteData,
  type WorktreeOps,
  type WorktreePrepareInput,
} from '@cairn/shared';
import { protectedFolderReason } from '@cairn/shared/plain-folder-path';
import {
  GIT_NET_RETRY_DELAYS_MS,
  type GitRunResult,
  gitPrim,
  rebaseBranchOntoPublishedTip,
  rebaseCommitterEnv,
  runGit,
  withGitCredentialFallback,
  withGitNetRetries,
} from './git.js';
import type { DaemonLogger } from './log.js';
import { daemonText } from './machine-locale.js';
import {
  hydrateWorktreeDeps,
  projectDepsTemplateDir,
  syncProjectDepsTemplate,
} from './workspace-deps-template.js';
import {
  runWorkspaceHook,
  WorkspaceHookError,
  workspaceHookErrorMessage,
} from './workspace-hooks.js';
import {
  archiveWorktreeMetadata,
  copyWorktreeIncludes,
  linkSharedDirectories,
  saveDirtyWorktreePatch,
} from './workspace-include.js';

const SETUP_DRIFT_FILE = 'cairn-setup-drift.json';
/** Paths Cairn itself put into the worktree (copied includes, linked shared dirs); never committed. */
const EXCLUDED_PATHS_FILE = 'cairn-excluded-paths.json';

type PathFingerprints = Record<string, string>;

async function worktreeFingerprint(cwd: string, path: string): Promise<string> {
  const full = join(cwd, path);
  if (!existsSync(full) && !isDanglingLink(full)) return 'absent';
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) return `link:${readlinkSync(full)}`;
  if (stat.isDirectory()) {
    const head = existsSync(join(full, '.git')) ? await gitPrim.head(full) : null;
    return `dir:${head ?? 'none'}`;
  }
  const executable = (stat.mode & 0o111) !== 0 ? 'x' : '-';
  return `file:${executable}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`;
}

function isDanglingLink(full: string): boolean {
  try {
    return lstatSync(full).isSymbolicLink();
  } catch {
    return false;
  }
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

// Legacy conversations are named by UUID; OAR worker sessions by a 21-character record id
// (newRecordId). Project dirs (`<projectId>/repo`) share the record-id shape, so a name match alone
// never makes a dir removable: every sweep also needs the dir to be a worktree, a read-only export
// or a marked scratch folder.
const CONV_DIR_PATTERN =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[A-Za-z0-9][A-Za-z0-9_-]{20})$/i;
const SCRATCH_MARKER = '.cairn-scratch-session';
export const DEFAULT_UNPUSHED_RECLAIM_GRACE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_DIRTY_RECLAIM_GRACE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ORPHAN_SWEEP_TTL_MS = 24 * 60 * 60 * 1000;
export const KEEP_LOG_DEDUP_MS = 60 * 60 * 1000;

export interface ReclaimFinishedInput {
  workspacesRoot: string;
  conversationIds: readonly string[];
  activeConversationIds: readonly string[];
  archiveMetadata?: Record<string, Record<string, unknown>>;
  now?: number;
  unpushedGraceTtlMs?: number;
  dirtyGraceTtlMs?: number;
}

export interface ReclaimArchivedProjectsInput {
  workspacesRoot: string;
  archivedProjectIds: readonly string[];
  activeConversationIds: readonly string[];
}

export interface WorkspaceManagerOpts {
  logger: DaemonLogger;
  orphanTtlMs?: number;
  hookTimeoutMs?: number;
  skipLogDedupMs?: number;
}

export class WorkspaceManager implements WorktreeOps {
  private readonly locks = new Map<string, Promise<unknown>>();
  private readonly skipLogAt = new Map<string, number>();
  private readonly logger: DaemonLogger;
  private readonly orphanTtlMs: number;
  private readonly hookTimeoutMs: number;
  private readonly skipLogDedupMs: number;

  constructor(opts: WorkspaceManagerOpts) {
    this.logger = opts.logger;
    this.orphanTtlMs = opts.orphanTtlMs ?? ORPHAN_WORKTREE_TTL_MS;
    this.hookTimeoutMs = opts.hookTimeoutMs ?? WORKSPACE_HOOK_TIMEOUT_MS;
    this.skipLogDedupMs = opts.skipLogDedupMs ?? KEEP_LOG_DEDUP_MS;
  }

  private logSkipOnce(name: string, reasonKey: string, message: string, now: number): void {
    const key = `${name}\0${reasonKey}`;
    const prev = this.skipLogAt.get(key);
    if (prev !== undefined && now - prev < this.skipLogDedupMs) return;
    this.skipLogAt.set(key, now);
    this.logger.workspace(message);
  }

  private clearSkipLogs(name: string): void {
    const prefix = `${name}\0`;
    for (const key of this.skipLogAt.keys()) {
      if (key.startsWith(prefix)) this.skipLogAt.delete(key);
    }
  }

  private async withProjectLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.locks.get(projectId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(projectId, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(projectId) === tail) this.locks.delete(projectId);
    }
  }

  async prepare(input: WorktreePrepareInput): Promise<PreparedWorkspace> {
    const cloneUrl = input.cloneUrl;
    const branch = input.branch ?? conversationBranch(input.conversationId);
    const convDir = join(input.workspacesRoot, input.conversationId);

    if (input.repoKind === 'local') {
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

    return this.withProjectLock(input.projectId, async () => {
      let targetOrigin = cloneUrl;
      let localBaseSyncFailure: string | undefined;
      if (input.repoKind === 'local') {
        const localOrigin = await gitPrim.originConfigUrl(cloneUrl).catch(() => null);
        if (localOrigin !== null && localOrigin.trim() !== '') {
          targetOrigin = localOrigin.trim();
          const fetchError = await gitPrim
            .fetch(cloneUrl, input.credentials ?? null)
            .then(() => null)
            .catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
          const syncBranch =
            input.baseBranch ?? (await gitPrim.remoteDefaultBranch(cloneUrl).catch(() => null));
          if (fetchError !== null) {
            localBaseSyncFailure = `fetch in ${cloneUrl} failed: ${fetchError}`;
          } else if (
            syncBranch &&
            (await gitPrim.hasRemoteBranch(cloneUrl, syncBranch).catch(() => false))
          ) {
            const current = await gitPrim.currentBranch(cloneUrl).catch(() => null);
            let sync: GitRunResult | null = null;
            if (current === syncBranch) {
              const statusRes = await runGit(['status', '--porcelain'], { cwd: cloneUrl }).catch(
                () => null,
              );
              if (statusRes?.code === 0 && statusRes.stdout.trim() === '') {
                sync = await runGit(['merge', '--ff-only', `origin/${syncBranch}`], {
                  cwd: cloneUrl,
                });
              }
            } else {
              sync = await runGit(['fetch', 'origin', `${syncBranch}:${syncBranch}`], {
                cwd: cloneUrl,
              });
            }
            if (sync !== null && sync.code !== 0) {
              localBaseSyncFailure = `${syncBranch} in ${cloneUrl} cannot fast-forward to origin/${syncBranch}: ${sync.stderr.trim() || sync.stdout.trim()}`;
            }
          }
        }
      }
      if (localBaseSyncFailure !== undefined) {
        this.logger.workspace(
          `Local checkout not synced (task still branches from origin/${input.baseBranch ?? 'default'} of the remote): ${localBaseSyncFailure}`,
        );
      }
      const baseRepoDir = join(input.workspacesRoot, input.projectId, 'repo');

      const credFallback = input.machineCredentialFallback === true;
      let credentialSource: GitCredentialSource = 'integration';
      let activeCredentials = input.credentials;
      const baseRefresh = input.refresh;
      const refreshCredentials =
        baseRefresh === undefined
          ? undefined
          : async () => {
              const fresh = await baseRefresh();
              activeCredentials = fresh;
              return fresh;
            };
      const runNet = async (
        what: string,
        op: (cred: BoundGitCredentials | null) => Promise<void>,
        onFallback?: (reason: string) => void,
      ): Promise<GitCredentialSource> => {
        const source = await withGitCredentialFallback(
          (cred) => {
            let attempt = 0;
            return withGitNetRetries(() => {
              if (attempt > 0) {
                this.logger.workspace(
                  `git ${what} network retry ${attempt}/${GIT_NET_RETRY_DELAYS_MS.length} after ${GIT_NET_RETRY_DELAYS_MS[attempt - 1]}ms`,
                );
              }
              attempt++;
              return op(cred);
            });
          },
          activeCredentials,
          {
            what,
            allowMachineFallback: credFallback,
            ...(refreshCredentials !== undefined ? { refresh: refreshCredentials } : {}),
            onFallback: (reason) => {
              onFallback?.(reason);
              this.logger.workspace(
                `git ${what} auth failed (per-step token), retrying with machine credentials: ${reason}`,
              );
            },
          },
        );
        if (source === 'machine') credentialSource = 'machine';
        return source;
      };
      if (!existsSync(join(baseRepoDir, '.git')) && !isBareish(baseRepoDir)) {
        const label = repoLabel(cloneUrl);
        const defaultBranchGuess = 'main';
        this.logger.workspace(`Cloning ${label} (branch: ${defaultBranchGuess})`);
        await runNet(
          'clone',
          (cred) => {
            if (existsSync(baseRepoDir)) rmSync(baseRepoDir, { recursive: true, force: true });
            const partial = process.env.CAIRN_GIT_PARTIAL_CLONE === '0' ? false : undefined;
            return gitPrim.cloneBare(
              cloneUrl,
              baseRepoDir,
              cred,
              partial !== undefined ? { partial } : {},
            );
          },
          () => rmSync(baseRepoDir, { recursive: true, force: true }),
        );
        if (targetOrigin !== cloneUrl) {
          await gitPrim.setRemoteUrl(baseRepoDir, targetOrigin);
          await runNet('fetch', (cred) => gitPrim.fetch(baseRepoDir, cred));
          await runNet('set-head', (cred) => gitPrim.remoteSetHeadAuto(baseRepoDir, cred));
        } else {
          await runNet('fetch', (cred) => gitPrim.fetch(baseRepoDir, cred));
        }
      } else {
        const origin = await gitPrim.originConfigUrl(baseRepoDir);
        const retargeted = origin !== null && origin !== targetOrigin;
        if (retargeted) {
          await gitPrim.setRemoteUrl(baseRepoDir, targetOrigin);
          this.logger.workspace('Repo origin re-pointed to the project clone URL');
        }
        await runNet('fetch', (cred) => gitPrim.fetch(baseRepoDir, cred));
        if (retargeted) {
          await runNet('set-head', (cred) => gitPrim.remoteSetHeadAuto(baseRepoDir, cred));
        }
      }
      const defaultBranch = input.baseBranch ?? (await gitPrim.remoteDefaultBranch(baseRepoDir));
      if (input.readonly === true) {
        const reused = await this.materializeReadonlyExport(
          baseRepoDir,
          convDir,
          branch,
          defaultBranch,
        );
        return {
          cwd: convDir,
          baseRepoDir,
          branch,
          defaultBranch,
          reused,
          readonly: true,
          hooks: [],
          credentialSource,
          ...(localBaseSyncFailure !== undefined ? { localBaseSyncFailure } : {}),
        };
      }

      if (isWorktreeDir(convDir) && !isReadonlyExportDir(convDir)) {
        if (await gitPrim.hasRemoteBranch(baseRepoDir, branch)) {
          const current = await gitPrim.currentBranch(convDir);
          const remoteAhead = await gitPrim.countRemoteAhead(baseRepoDir, branch);
          const remoteTip =
            remoteAhead > 0
              ? await gitPrim.resolveRef(baseRepoDir, `refs/remotes/origin/${branch}`)
              : null;
          if (remoteAhead > 0 && current !== branch) {
            const localTip = await gitPrim.resolveRef(baseRepoDir, `refs/heads/${branch}`);
            const landed =
              remoteTip !== null &&
              localTip !== null &&
              (await gitPrim.localWorkAlreadyLanded(
                baseRepoDir,
                localTip,
                `refs/remotes/origin/${defaultBranch}`,
              ));
            if (!landed) throw new RemoteBranchDivergedError(branch);
            const switched = await runGit(['checkout', '-B', branch, remoteTip], { cwd: convDir });
            if (switched.code !== 0) throw new RemoteBranchDivergedError(branch);
            await gitPrim.recordPublishedTip(baseRepoDir, branch, remoteTip);
            this.logger.workspace(
              `Reused worktree returned to ${branch} from published tip ${remoteTip} (local work already on ${defaultBranch})`,
            );
          }
          if (remoteAhead > 0) {
            if (remoteTip === null) throw new RemoteBranchDivergedError(branch);
            const staleRemote = await gitPrim.isPublishedBranchStale(
              baseRepoDir,
              branch,
              remoteTip,
              defaultBranch,
            );
            if (staleRemote) {
              this.logger.workspace(
                `Reused worktree (local ${branch} already rebased ahead of stale origin/${branch})`,
              );
            } else {
              const synced = await rebaseBranchOntoPublishedTip(
                convDir,
                branch,
                remoteTip,
                await rebaseCommitterEnv(convDir, branch, null),
              );
              if ('error' in synced) {
                throw new Error(
                  `${RETRY_PARKED_MARK}: ${branch} cannot be reconciled with origin/${branch} — a previous attempt advanced the published branch and the work left in this workspace cannot be replayed onto it (${synced.error}). Reconcile ${branch} by hand, then retry the task.`,
                );
              }
              await gitPrim.recordPublishedTip(baseRepoDir, branch, remoteTip);
              this.logger.workspace(
                `Reused worktree rebased onto the published tip (origin/${branch} moved +${remoteAhead})`,
              );
            }
          } else if ((await gitPrim.readPublishedTip(baseRepoDir, branch)) === null) {
            const remoteCurrent = await gitPrim.resolveRef(
              baseRepoDir,
              `refs/remotes/origin/${branch}`,
            );
            if (remoteCurrent !== null) {
              await gitPrim.recordPublishedTip(baseRepoDir, branch, remoteCurrent);
            }
          }
        }
        this.logger.workspace('Worktree reused');
        const hooks = await this.runHookStage(
          convDir,
          'resume',
          input.hookCredentials === undefined ? input.credentials : input.hookCredentials,
          input.env,
        );
        return {
          cwd: convDir,
          baseRepoDir,
          branch,
          defaultBranch,
          reused: true,
          hooks,
          credentialSource,
          ...(localBaseSyncFailure !== undefined ? { localBaseSyncFailure } : {}),
        };
      }

      if (
        input.baseBranch != null &&
        !(await gitPrim.hasRemoteBranch(baseRepoDir, defaultBranch))
      ) {
        throw new Error(`remote has no base branch (origin/${defaultBranch} missing)`);
      }
      if (existsSync(convDir)) rmSync(convDir, { recursive: true, force: true });
      await gitPrim.worktreePrune(baseRepoDir);
      const remoteHas = await gitPrim.hasRemoteBranch(baseRepoDir, branch);
      const localHas = await gitPrim.hasLocalBranch(baseRepoDir, branch);
      if (!(await gitPrim.hasRemoteBranch(baseRepoDir, defaultBranch)) && !remoteHas) {
        throw new Error(`remote has no base branch (origin/${defaultBranch} missing)`);
      }
      const publishedRef = remoteHas ? `origin/${branch}` : `origin/${defaultBranch}`;
      const keepLocalBranch =
        localHas &&
        (await this.localBranchHoldsUnpublishedWork(
          baseRepoDir,
          branch,
          publishedRef,
          defaultBranch,
        ));
      if (localHas && !keepLocalBranch) await gitPrim.branchDelete(baseRepoDir, branch);
      const base = keepLocalBranch ? null : publishedRef;
      await gitPrim.worktreeAdd(baseRepoDir, branch, convDir, base);
      if (remoteHas && !keepLocalBranch) {
        const remoteTip = await gitPrim.resolveRef(baseRepoDir, `refs/remotes/origin/${branch}`);
        if (remoteTip !== null) await gitPrim.recordPublishedTip(baseRepoDir, branch, remoteTip);
      }
      this.logger.workspace(
        `Worktree added (${branch} from ${base ?? `local ${branch}, ahead of ${publishedRef}`})`,
      );
      const sourceDir = input.repoKind === 'local' ? cloneUrl : baseRepoDir;
      const sourceIsBare = isBareish(sourceDir) && !existsSync(join(sourceDir, '.git'));
      const includeFileDir = existsSync(join(convDir, '.worktreeinclude')) ? convDir : sourceDir;
      const copiedIncludeFiles = sourceIsBare
        ? []
        : copyWorktreeIncludes({
            sourceDir,
            targetDir: convDir,
            includeFileDir,
          });
      if (copiedIncludeFiles.length > 0) {
        this.logger.workspace(
          `Copied ${copiedIncludeFiles.length} .worktreeinclude file(s) into worktree`,
        );
      }
      const linkedSharedDirectories =
        !sourceIsBare && input.sharedDirectories && input.sharedDirectories.length > 0
          ? linkSharedDirectories({
              sourceDir,
              targetDir: convDir,
              directories: input.sharedDirectories,
            })
          : [];
      if (process.env.CAIRN_DISABLE_DEPS_TEMPLATE !== '1') {
        const depResult = await hydrateWorktreeDeps({
          workspacesRoot: input.workspacesRoot,
          projectId: input.projectId,
          worktreeDir: convDir,
        }).catch(() => ({ hydrated: false, strategy: 'skipped' as const }));
        if (depResult.hydrated) {
          this.logger.workspace(`Hydrated worktree dependencies via ${depResult.strategy}`);
        }
      }
      if (linkedSharedDirectories.length > 0) {
        this.logger.workspace(`Linked shared directories: ${linkedSharedDirectories.join(', ')}`);
      }
      await this.recordExcludedPaths(convDir, [...copiedIncludeFiles, ...linkedSharedDirectories]);
      const hookCredentials =
        input.hookCredentials === undefined ? input.credentials : input.hookCredentials;
      if (input.waitForSetup === false) {
        const setupPending = this.runHookStage(convDir, 'setup', hookCredentials, input.env).then(
          () => undefined,
        );
        return {
          cwd: convDir,
          baseRepoDir,
          branch,
          defaultBranch,
          reused: false,
          hooks: [],
          credentialSource,
          ...(localBaseSyncFailure !== undefined ? { localBaseSyncFailure } : {}),
          copiedIncludeFiles,
          linkedSharedDirectories,
          setupPending,
        };
      }
      const hooks = await this.runHookStage(convDir, 'setup', hookCredentials, input.env);
      if (process.env.CAIRN_DISABLE_DEPS_TEMPLATE !== '1') {
        await syncProjectDepsTemplate({
          workspacesRoot: input.workspacesRoot,
          projectId: input.projectId,
          worktreeDir: convDir,
        }).catch(() => false);
      }
      return {
        cwd: convDir,
        baseRepoDir,
        branch,
        defaultBranch,
        reused: false,
        hooks,
        credentialSource,
        ...(localBaseSyncFailure !== undefined ? { localBaseSyncFailure } : {}),
        copiedIncludeFiles,
        linkedSharedDirectories,
      };
    });
  }

  private async materializeReadonlyExport(
    baseRepoDir: string,
    convDir: string,
    branch: string,
    defaultBranch: string,
  ): Promise<boolean> {
    const marker = join(convDir, READONLY_EXPORT_MARKER);
    if (isReadonlyExportDir(convDir)) {
      const now = new Date();
      utimesSync(marker, now, now);
      this.logger.workspace('Readonly export reused');
      return true;
    }
    if (isWorktreeDir(convDir) && !isReadonlyExportDir(convDir)) await this.removeStale(convDir);
    if (existsSync(convDir)) rmSync(convDir, { recursive: true, force: true });
    await gitPrim.worktreePrune(baseRepoDir);
    if (await gitPrim.hasLocalBranch(baseRepoDir, branch)) {
      await gitPrim.branchDelete(baseRepoDir, branch);
    }
    if (!(await gitPrim.hasRemoteBranch(baseRepoDir, defaultBranch))) {
      throw new Error(`remote has no base branch (origin/${defaultBranch} missing)`);
    }
    mkdirSync(convDir, { recursive: true });
    await gitPrim.exportTree(baseRepoDir, `origin/${defaultBranch}`, convDir);
    writeFileSync(marker, `readonly export of origin/${defaultBranch}\n`);
    this.logger.workspace(`Readonly export (origin/${defaultBranch}, no git metadata)`);
    return false;
  }

  private async runHookStage(
    cwd: string,
    name: 'setup' | 'resume',
    credentials: BoundGitCredentials | null,
    env?: NodeJS.ProcessEnv,
  ): Promise<WorkspaceHookNoteData[]> {
    try {
      const note = await this.recordingSetupDrift(cwd, () =>
        runWorkspaceHook({
          cwd,
          name,
          credentials,
          env,
          timeoutMs: this.hookTimeoutMs,
          log: (line) => this.logger.workspace(line),
        }),
      );
      return note === null ? [] : [note];
    } catch (err) {
      if (err instanceof WorkspaceHookError) {
        if (name === 'resume') {
          this.logger.workspace(`resume hook failed (non-fatal, continuing): ${err.message}`);
          return [err.note];
        }
        if (isMissingCommandHookNote(err.note)) {
          const missing = missingSetupCommand(err.note.output);
          this.logger.workspace(
            `setup hook failed due to missing command (${missing ?? `exit ${err.note.exitCode ?? 'unknown'}`}); keeping worktree and handing output to agent session`,
          );
          return [err.note];
        }
        try {
          await this.removeStale(cwd);
        } catch {}
        throw new Error(workspaceHookErrorMessage(err.note), { cause: err });
      }
      throw err;
    }
  }

  private async recordExcludedPaths(cwd: string, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    const file = await gitPrim.gitPath(cwd, EXCLUDED_PATHS_FILE);
    const merged = new Set([...readExcludedPaths(file), ...paths]);
    writeFileSync(file, JSON.stringify([...merged]));
  }

  private async recordingSetupDrift<T>(cwd: string, run: () => Promise<T>): Promise<T> {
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

  async commitAll(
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
      this.logger.workspace(`workspace setup drift left out of the commit: ${path}`);
    }
    const leaked = await gitPrim.stagedPathsContaining(cwd, BRIEF_MARKER_BEGIN, [
      ...BRIEF_RECONCILE_FILENAMES,
    ]);
    for (const path of leaked) {
      await gitPrim.unstagePath(cwd, path);
      this.logger.workspace(`brief marker dropped from commit: ${path}`);
    }
    const committed = await gitPrim.commit(cwd, message, identity, this.hookTimeoutMs);
    const head = await gitPrim.head(cwd);
    return { committed, head, setupDrift };
  }

  async briefMarkerInRef(cwd: string, ref: string): Promise<string[]> {
    return gitPrim.pathsContainingInRef(cwd, ref, BRIEF_MARKER_BEGIN, [
      ...BRIEF_RECONCILE_FILENAMES,
    ]);
  }

  async unpushedCommitCount(cwd: string, ref = 'HEAD'): Promise<number> {
    return gitPrim.unpushedCommitCount(cwd, ref);
  }

  async push(
    cwd: string,
    branch: string,
    credentials: BoundGitCredentials | null,
    publication: PushPublication,
  ): Promise<void> {
    if (isReadonlyExportDir(cwd)) throw new ReadOnlyWorkspaceError(cwd);
    await withGitNetRetries(() =>
      gitPrim.push(
        cwd,
        branch,
        credentials,
        (local, remote) =>
          this.logger.workspace(
            `push of ${branch} already contained in origin/${branch} (local ${local.slice(0, 7)}, remote ${remote.slice(0, 7)}); nothing to push`,
          ),
        publication.identity,
      ),
    );
  }

  async mergeDefaultBranch(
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
    this.logger.workspace(`setup drift reset before merge: ${setupDrift.join(', ')}`);
    const output = await gitPrim.mergeNoEdit(cwd, `origin/${defaultBranch}`);
    try {
      await this.recordingSetupDrift(cwd, () =>
        runWorkspaceHook({
          cwd,
          name: 'setup',
          credentials,
          env,
          timeoutMs: this.hookTimeoutMs,
          log: (line) => this.logger.workspace(line),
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

  async headCommit(cwd: string): Promise<string | null> {
    return gitPrim.head(cwd);
  }

  async countAhead(cwd: string, defaultBranch: string): Promise<number> {
    return gitPrim.countAhead(cwd, defaultBranch);
  }

  async commitsAhead(cwd: string, defaultBranch: string): Promise<string[]> {
    return gitPrim.commitsAhead(cwd, defaultBranch);
  }

  async currentBranch(cwd: string): Promise<string | null> {
    return gitPrim.currentBranch(cwd);
  }

  async branchesWithNewCommits(
    cwd: string,
    baseCommit: string,
    sinceMs: number,
  ): Promise<string[]> {
    return gitPrim.branchesWithNewCommits(cwd, baseCommit, sinceMs);
  }

  async fetchBranch(cwd: string, branch: string): Promise<boolean> {
    return gitPrim.fetchBranch(cwd, branch);
  }

  async isAncestor(cwd: string, ancestor: string, ref: string): Promise<boolean> {
    return gitPrim.isAncestor(cwd, ancestor, ref);
  }

  async hasCommitsSince(cwd: string, baseCommit: string, sinceMs: number): Promise<boolean> {
    return gitPrim.hasCommitsSince(cwd, baseCommit, sinceMs);
  }

  async diffAgainstDefault(cwd: string, defaultBranch: string): Promise<string> {
    return gitPrim.diffAgainstRemoteDefault(cwd, defaultBranch);
  }

  async restoreCheckpoint(cwd: string, commit: string): Promise<void> {
    await gitPrim.resetHard(cwd, commit);
    await gitPrim.cleanFd(cwd);
    this.logger.workspace('Worktree restored');
  }

  async cleanupOrphans(input: OrphanCleanupInput): Promise<string[]> {
    const ttlMs = input.ttlMs > 0 ? input.ttlMs : this.orphanTtlMs;
    const active = new Set(input.activeConversationIds);
    const removed: string[] = [];
    let entries: string[] = [];
    try {
      entries = readdirSync(input.workspacesRoot);
    } catch {
      return removed;
    }
    for (const name of entries) {
      if (name.startsWith('.') || active.has(name)) continue;
      const dir = join(input.workspacesRoot, name);
      let isDir = false;
      try {
        isDir = lstatSync(dir).isDirectory();
      } catch {
        continue;
      }
      if (!isDir) continue;
      if (isProjectCloneDir(dir)) continue;
      if (isReadonlyExportDir(dir)) {
        const activity = Math.max(
          statSync(dir).mtimeMs,
          statSync(join(dir, READONLY_EXPORT_MARKER)).mtimeMs,
        );
        if (input.now - activity < ttlMs) continue;
        rmSync(dir, { recursive: true, force: true });
        this.clearSkipLogs(name);
        removed.push(name);
        continue;
      }
      if (!isWorktreeDir(dir)) {
        let activity = statSync(dir).mtimeMs;
        if (isScratchDir(dir)) {
          try {
            activity = Math.max(activity, statSync(join(dir, SCRATCH_MARKER)).mtimeMs);
          } catch {}
        }
        if (input.now - activity < ttlMs) continue;
        try {
          rmSync(dir, { recursive: true, force: true });
          this.clearSkipLogs(name);
          this.logger.workspace(`removed orphan workspace dir ${name}`);
          removed.push(name);
        } catch (err) {
          this.logger.workspace(
            `orphan cleanup failed for ${name}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        continue;
      }
      const age = input.now - (await this.lastActivity(dir));
      if (age < ttlMs) continue;
      try {
        const dirty = await gitPrim.dirtyPaths(dir);
        if (dirty.length > 0) {
          this.logSkipOnce(
            name,
            'orphan-dirty',
            `skipping orphan cleanup for ${name}: worktree has uncommitted changes`,
            input.now,
          );
          continue;
        }
        const unpushed = await gitPrim.unpushedCommitCount(dir);
        let preserveBranch = false;
        let extraMeta: Record<string, unknown> | undefined;
        if (unpushed > 0) {
          const unmerged = await gitPrim.unmergedPatchCount(dir);
          if (unmerged === 0) {
            extraMeta = { patchEquivalentOnRemote: true, unpushedCommits: unpushed };
          } else if (input.reclaimUnpushedAfterGrace === true) {
            preserveBranch = true;
            extraMeta = {
              unpushedCommits: unpushed,
              reclaimedAfterGraceTtl: true,
              preservedBranchRef: true,
            };
          } else {
            this.logSkipOnce(
              name,
              `orphan-unpushed:${unpushed}`,
              `skipping orphan cleanup for ${name}: worktree has ${unpushed} unpushed commit(s)`,
              input.now,
            );
            continue;
          }
        }
        const branch = await gitPrim.currentBranch(dir);
        const commonDir = await gitPrim.commonGitDir(dir);
        const mergedMetadata =
          input.archiveMetadata?.[name] !== undefined || extraMeta !== undefined
            ? { ...(input.archiveMetadata?.[name] ?? {}), ...(extraMeta ?? {}) }
            : undefined;
        archiveWorktreeMetadata({
          workspacesRoot: input.workspacesRoot,
          conversationId: name,
          branch,
          baseRepoDir: commonDir === null ? null : baseRepoDirFromCommonGitDir(commonDir),
          lastActivityMs: input.now - age,
          reason: 'orphan',
          ...(mergedMetadata !== undefined ? { metadata: mergedMetadata } : {}),
        });
        if (preserveBranch && commonDir !== null) {
          const baseRepoDir = baseRepoDirFromCommonGitDir(commonDir);
          await gitPrim.worktreeRemoveForce(baseRepoDir, dir);
          await gitPrim.worktreePrune(baseRepoDir);
          this.logger.workspace(
            `released orphan workspace ${name}${branch === null ? '' : ` (branch ${branch} kept)`}`,
          );
        } else {
          await this.removeStale(dir);
        }
        this.clearSkipLogs(name);
        removed.push(name);
      } catch (err) {
        this.logger.workspace(
          `orphan cleanup failed for ${name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return removed;
  }

  listConversationWorkspaces(workspacesRoot: string): string[] {
    let entries: string[] = [];
    try {
      entries = readdirSync(workspacesRoot);
    } catch {
      return [];
    }
    return entries.filter((name) => {
      if (!CONV_DIR_PATTERN.test(name)) return false;
      const dir = join(workspacesRoot, name);
      return isWorktreeDir(dir) || isScratchDir(dir);
    });
  }

  listCachedProjectIds(workspacesRoot: string): string[] {
    let entries: string[] = [];
    try {
      entries = readdirSync(workspacesRoot);
    } catch {
      return [];
    }
    return entries
      .filter((name) => {
        const repoDir = join(workspacesRoot, name, 'repo');
        return existsSync(join(repoDir, '.git')) || isBareish(repoDir);
      })
      .sort()
      .slice(0, 256);
  }

  async reclaimArchivedProjectRepos(input: ReclaimArchivedProjectsInput): Promise<string[]> {
    if (input.archivedProjectIds.length === 0) return [];
    const active = new Set(input.activeConversationIds);
    const reclaimed: string[] = [];
    for (const projectId of input.archivedProjectIds) {
      if (
        !projectId ||
        projectId.includes('/') ||
        projectId.includes('\\') ||
        projectId.includes('..')
      ) {
        continue;
      }
      const removed = await this.withProjectLock(projectId, async () => {
        const projectDir = join(input.workspacesRoot, projectId);
        const baseRepoDir = join(projectDir, 'repo');
        if (!existsSync(baseRepoDir)) return false;
        await gitPrim.worktreePrune(baseRepoDir).catch(() => {});
        const linked = await gitPrim.linkedWorktreePaths(baseRepoDir).catch(() => [baseRepoDir]);
        if (linked.some((wt) => existsSync(wt))) return false;
        for (const convId of this.listConversationWorkspaces(input.workspacesRoot)) {
          if (active.has(convId)) {
            const commonDir = await gitPrim
              .commonGitDir(join(input.workspacesRoot, convId))
              .catch(() => null);
            if (
              commonDir !== null &&
              resolve(baseRepoDirFromCommonGitDir(commonDir)) === resolve(baseRepoDir)
            ) {
              return false;
            }
          }
        }
        rmSync(baseRepoDir, { recursive: true, force: true });
        const depsDir = projectDepsTemplateDir(input.workspacesRoot, projectId);
        if (existsSync(depsDir)) {
          rmSync(depsDir, { recursive: true, force: true });
        }
        try {
          if (readdirSync(projectDir).length === 0) {
            rmSync(projectDir, { recursive: true, force: true });
          }
        } catch {}
        this.logger.workspace(`reclaimed archived project base repo ${projectId}`);
        return true;
      });
      if (removed) reclaimed.push(projectId);
    }
    return reclaimed;
  }

  /** Create the folder of a no-project OAR session and mark it as a session scratch folder. */
  prepareScratch(workspacesRoot: string, sessionId: string): string {
    const dir = join(workspacesRoot, sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, SCRATCH_MARKER), `${sessionId}\n`);
    return dir;
  }

  /**
   * True when the local task branch holds unpublished work (keep it, never delete); false when it
   * is equal to or behind the published ref. Diverged branches park the task unless the local
   * commits already landed on the base branch — after a ship the local branch is stale, not
   * unpublished work, so a follow-up must rebuild from the published ref instead of parking.
   */
  private async localBranchHoldsUnpublishedWork(
    baseRepoDir: string,
    branch: string,
    publishedRef: string,
    defaultBranch: string,
  ): Promise<boolean> {
    const localTip = await gitPrim.resolveRef(baseRepoDir, `refs/heads/${branch}`);
    const publishedTip = await gitPrim.resolveRef(baseRepoDir, publishedRef);
    if (localTip === null || publishedTip === null || localTip === publishedTip) return false;
    if (await gitPrim.isAncestor(baseRepoDir, localTip, publishedTip)) return false;
    if (await gitPrim.isAncestor(baseRepoDir, publishedTip, localTip)) return true;
    if (
      localTip !== null &&
      (await gitPrim.localWorkAlreadyLanded(
        baseRepoDir,
        localTip,
        `refs/remotes/origin/${defaultBranch}`,
      ))
    ) {
      this.logger.workspace(
        `Local ${branch} work already landed on ${defaultBranch}; rebuilding from ${publishedRef}`,
      );
      return false;
    }
    if (
      publishedRef === `origin/${branch}` &&
      (await gitPrim.isPublishedBranchStale(baseRepoDir, branch, publishedTip, defaultBranch))
    ) {
      return true;
    }
    throw new Error(
      `${RETRY_PARKED_MARK}: ${branch} cannot be reconciled with ${publishedRef} — the local task branch (${localTip}) and the published branch (${publishedTip}) both hold commits the other lacks; nothing was deleted. Reconcile ${branch} by hand, then retry the task.`,
    );
  }

  async reclaimFinished(input: ReclaimFinishedInput): Promise<string[]> {
    const active = new Set(input.activeConversationIds);
    const wanted = new Set(input.conversationIds);
    const now = input.now ?? Date.now();
    const unpushedGraceTtlMs = input.unpushedGraceTtlMs ?? DEFAULT_UNPUSHED_RECLAIM_GRACE_MS;
    const dirtyGraceTtlMs = input.dirtyGraceTtlMs ?? DEFAULT_DIRTY_RECLAIM_GRACE_MS;
    let entries: string[] = [];
    try {
      entries = readdirSync(input.workspacesRoot);
    } catch {
      return [];
    }
    const candidates = entries.filter(
      (name) =>
        CONV_DIR_PATTERN.test(name) &&
        wanted.has(name) &&
        !active.has(name) &&
        (isWorktreeDir(join(input.workspacesRoot, name)) ||
          isScratchDir(join(input.workspacesRoot, name))),
    );
    const aged = await Promise.all(
      candidates.map(async (name) => ({
        name,
        dir: join(input.workspacesRoot, name),
        activity: await this.lastActivity(join(input.workspacesRoot, name)),
      })),
    );
    aged.sort((a, b) => a.activity - b.activity);
    const removed: string[] = [];
    for (const candidate of aged) {
      const { dir, name } = candidate;
      if (!existsSync(dir)) continue;
      if (isScratchDir(dir)) {
        rmSync(dir, { recursive: true, force: true });
        this.clearSkipLogs(name);
        this.logger.workspace(`released finished scratch folder ${name}`);
        removed.push(name);
        continue;
      }
      try {
        const dirty = await gitPrim.dirtyPaths(dir);
        let extraMeta: Record<string, unknown> | undefined;
        if (dirty.length > 0) {
          if (now - candidate.activity < dirtyGraceTtlMs) {
            this.logSkipOnce(
              name,
              'reclaim-dirty',
              `keeping finished workspace ${name}: worktree has uncommitted changes`,
              now,
            );
            continue;
          }
          const diffRes = await runGit(['diff', 'HEAD'], { cwd: dir, timeoutMs: 15_000 }).catch(
            () => null,
          );
          saveDirtyWorktreePatch({
            workspacesRoot: input.workspacesRoot,
            conversationId: name,
            diffText: diffRes?.code === 0 ? diffRes.stdout : '',
            untrackedPaths: dirty,
          });
          extraMeta = {
            savedDirtyPatch: true,
            dirtyFileCount: dirty.length,
            reclaimedAfterDirtyGraceTtl: true,
          };
        }
        const unpushed = await gitPrim.unpushedCommitCount(dir);
        if (unpushed > 0) {
          const unmerged = await gitPrim.unmergedPatchCount(dir);
          if (unmerged === 0) {
            extraMeta = {
              ...(extraMeta ?? {}),
              patchEquivalentOnRemote: true,
              unpushedCommits: unpushed,
            };
          } else if (now - candidate.activity >= unpushedGraceTtlMs) {
            extraMeta = {
              ...(extraMeta ?? {}),
              unpushedCommits: unpushed,
              reclaimedAfterGraceTtl: true,
            };
          } else {
            this.logSkipOnce(
              name,
              `reclaim-unpushed:${unpushed}`,
              `keeping finished workspace ${name}: worktree has ${unpushed} unpushed commit(s)`,
              now,
            );
            continue;
          }
        }
        const branch = await gitPrim.currentBranch(dir);
        const commonDir = await gitPrim.commonGitDir(dir);
        if (commonDir === null) continue;
        const baseRepoDir = baseRepoDirFromCommonGitDir(commonDir);
        const mergedMetadata =
          input.archiveMetadata?.[name] !== undefined || extraMeta !== undefined
            ? { ...(input.archiveMetadata?.[name] ?? {}), ...(extraMeta ?? {}) }
            : undefined;
        archiveWorktreeMetadata({
          workspacesRoot: input.workspacesRoot,
          conversationId: name,
          branch,
          baseRepoDir,
          lastActivityMs: candidate.activity,
          reason: 'reclaim',
          ...(mergedMetadata !== undefined ? { metadata: mergedMetadata } : {}),
        });
        await gitPrim.worktreeRemoveForce(baseRepoDir, dir);
        await gitPrim.worktreePrune(baseRepoDir);
        this.clearSkipLogs(name);
        this.logger.workspace(
          `released finished workspace ${name}${branch === null ? '' : ` (branch ${branch} kept)`}`,
        );
        removed.push(name);
      } catch (err) {
        this.logger.workspace(
          `releasing finished workspace ${name} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    return removed;
  }

  async removeStale(convDir: string): Promise<void> {
    const branch = await gitPrim.currentBranch(convDir);
    const commonDir = await gitPrim.commonGitDir(convDir);
    if (commonDir !== null) {
      const baseRepoDir = baseRepoDirFromCommonGitDir(commonDir);
      await gitPrim.worktreeRemoveForce(baseRepoDir, convDir);
      await gitPrim.worktreePrune(baseRepoDir);
      if (branch !== null) {
        await gitPrim.branchDelete(baseRepoDir, branch).catch(() => {});
      }
      return;
    }
    rmSync(convDir, { recursive: true, force: true });
  }

  private async lastActivity(dir: string): Promise<number> {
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
}

function isWorktreeDir(dir: string): boolean {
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

function isProjectCloneDir(dir: string): boolean {
  return existsSync(join(dir, 'repo'));
}

function isScratchDir(dir: string): boolean {
  return existsSync(join(dir, SCRATCH_MARKER)) && !isWorktreeDir(dir);
}

function isReadonlyExportDir(dir: string): boolean {
  return existsSync(join(dir, READONLY_EXPORT_MARKER));
}

function isBareish(dir: string): boolean {
  return existsSync(join(dir, 'HEAD'));
}

function baseRepoDirFromCommonGitDir(commonDir: string): string {
  return basename(commonDir) === '.git' ? dirname(commonDir) : commonDir;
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

export { CONV_DIR_PATTERN };
