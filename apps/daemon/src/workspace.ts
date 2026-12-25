import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BoundGitCredentials,
  BRIEF_MARKER_BEGIN,
  BRIEF_RECONCILE_FILENAMES,
  type CommitIdentity,
  ORPHAN_WORKTREE_TTL_MS,
  type OrphanCleanupInput,
  type PreparedWorkspace,
  type PushPublication,
  ReadOnlyWorkspaceError,
  WORKSPACE_HOOK_TIMEOUT_MS,
  type WorktreeOps,
  type WorktreePrepareInput,
} from '@cairn/shared';
import { gitPrim, withGitNetRetries } from './git.js';
import type { DaemonLogger } from './log.js';
import {
  DEFAULT_ORPHAN_SWEEP_TTL_MS,
  isReadonlyExportDir,
  KEEP_LOG_DEDUP_MS,
  localRepoUnreachableMessage,
  repoLabel,
  SCRATCH_MARKER,
} from './workspace/paths.js';
import { prepareWorktreeWorkspace } from './workspace/prepare.js';
import {
  cleanupOrphanWorkspaces,
  listCachedProjectIds,
  listConversationWorkspaces,
  type ReclaimArchivedProjectsInput,
  type ReclaimContext,
  type ReclaimFinishedInput,
  reclaimArchivedProjectRepos,
  reclaimFinishedWorkspaces,
  removeStaleWorktree,
} from './workspace/reclaim.js';
import { commitWorktreeAll, mergeWorktreeDefaultBranch } from './workspace/setup-env.js';

export {
  DEFAULT_ORPHAN_SWEEP_TTL_MS,
  KEEP_LOG_DEDUP_MS,
  localRepoUnreachableMessage,
  type ReclaimArchivedProjectsInput,
  type ReclaimFinishedInput,
  repoLabel,
};

const PROJECT_FOLDER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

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

  private reclaimContext(): ReclaimContext {
    return {
      logger: this.logger,
      orphanTtlMs: this.orphanTtlMs,
      logSkipOnce: (name, reasonKey, message, now) =>
        this.logSkipOnce(name, reasonKey, message, now),
      clearSkipLogs: (name) => this.clearSkipLogs(name),
      withProjectLock: (projectId, fn) => this.withProjectLock(projectId, fn),
    };
  }

  async prepare(input: WorktreePrepareInput): Promise<PreparedWorkspace> {
    return prepareWorktreeWorkspace(
      {
        logger: this.logger,
        hookTimeoutMs: this.hookTimeoutMs,
        withProjectLock: (projectId, fn) => this.withProjectLock(projectId, fn),
      },
      input,
    );
  }

  async commitAll(
    cwd: string,
    message: string,
    identity: CommitIdentity,
  ): Promise<{ committed: boolean; head: string | null; setupDrift: string[] }> {
    return commitWorktreeAll(
      { logger: this.logger, hookTimeoutMs: this.hookTimeoutMs },
      cwd,
      message,
      identity,
    );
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
    return mergeWorktreeDefaultBranch(
      { logger: this.logger, hookTimeoutMs: this.hookTimeoutMs },
      cwd,
      defaultBranch,
      credentials,
      env,
    );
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
    return cleanupOrphanWorkspaces(this.reclaimContext(), input);
  }

  listConversationWorkspaces(workspacesRoot: string): string[] {
    return listConversationWorkspaces(workspacesRoot);
  }

  listCachedProjectIds(workspacesRoot: string): string[] {
    return listCachedProjectIds(workspacesRoot);
  }

  async reclaimArchivedProjectRepos(input: ReclaimArchivedProjectsInput): Promise<string[]> {
    return reclaimArchivedProjectRepos(this.reclaimContext(), input);
  }

  prepareProjectFolder(home: string, projectId: string): string {
    if (!PROJECT_FOLDER_NAME.test(projectId)) {
      throw new Error(`project id ${JSON.stringify(projectId)} cannot name a folder`);
    }
    const dir = join(home, 'projects', projectId);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  prepareScratch(workspacesRoot: string, sessionId: string): string {
    const dir = join(workspacesRoot, sessionId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, SCRATCH_MARKER), `${sessionId}\n`);
    return dir;
  }

  async reclaimFinished(input: ReclaimFinishedInput): Promise<string[]> {
    return reclaimFinishedWorkspaces(this.reclaimContext(), input);
  }

  async removeStale(convDir: string): Promise<void> {
    return removeStaleWorktree(convDir);
  }
}
