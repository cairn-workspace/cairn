import { existsSync, lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type OrphanCleanupInput, READONLY_EXPORT_MARKER } from '@cairn/shared';
import { gitPrim } from '../git.js';
import type { DaemonLogger } from '../log.js';
import { projectDepsTemplateDir } from '../workspace-deps-template.js';
import { archiveWorktreeMetadata, saveDirtyWorktreePatch } from '../workspace-include.js';
import {
  baseRepoDirFromCommonGitDir,
  CONV_DIR_PATTERN,
  DEFAULT_DIRTY_RECLAIM_GRACE_MS,
  DEFAULT_UNPUSHED_RECLAIM_GRACE_MS,
  hasGitRepoOrBare,
  isProjectCloneDir,
  isReadonlyExportDir,
  isScratchDir,
  isWorktreeDir,
  lastWorkspaceActivity,
  SCRATCH_MARKER,
} from './paths.js';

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

export interface ReclaimContext {
  logger: DaemonLogger;
  orphanTtlMs: number;
  logSkipOnce: (name: string, reasonKey: string, message: string, now: number) => void;
  clearSkipLogs: (name: string) => void;
  withProjectLock: <T>(projectId: string, fn: () => Promise<T>) => Promise<T>;
}

export async function removeStaleWorktree(convDir: string): Promise<void> {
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

export function listConversationWorkspaces(workspacesRoot: string): string[] {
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

export function listCachedProjectIds(workspacesRoot: string): string[] {
  let entries: string[] = [];
  try {
    entries = readdirSync(workspacesRoot);
  } catch {
    return [];
  }
  return entries
    .filter((name) => {
      const repoDir = join(workspacesRoot, name, 'repo');
      return hasGitRepoOrBare(repoDir);
    })
    .sort()
    .slice(0, 256);
}

export async function cleanupOrphanWorkspaces(
  ctx: ReclaimContext,
  input: OrphanCleanupInput,
): Promise<string[]> {
  const ttlMs = input.ttlMs > 0 ? input.ttlMs : ctx.orphanTtlMs;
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
      ctx.clearSkipLogs(name);
      removed.push(name);
      continue;
    }
    if (!isWorktreeDir(dir)) {
      let activity = statSync(dir).mtimeMs;
      if (isScratchDir(dir)) {
        try {
          activity = Math.max(activity, statSync(join(dir, SCRATCH_MARKER)).mtimeMs);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
            console.warn('[workspace-reclaim] failed to stat scratch marker', {
              dir,
              err: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
      if (input.now - activity < ttlMs) continue;
      try {
        rmSync(dir, { recursive: true, force: true });
        ctx.clearSkipLogs(name);
        ctx.logger.workspace(`removed orphan workspace dir ${name}`);
        removed.push(name);
      } catch (err) {
        ctx.logger.workspace(
          `orphan cleanup failed for ${name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      continue;
    }
    const age = input.now - (await lastWorkspaceActivity(dir));
    if (age < ttlMs) continue;
    try {
      const dirty = await gitPrim.dirtyPaths(dir);
      if (dirty.length > 0) {
        ctx.logSkipOnce(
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
          ctx.logSkipOnce(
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
        ctx.logger.workspace(
          `released orphan workspace ${name}${branch === null ? '' : ` (branch ${branch} kept)`}`,
        );
      } else {
        await removeStaleWorktree(dir);
      }
      ctx.clearSkipLogs(name);
      removed.push(name);
    } catch (err) {
      ctx.logger.workspace(
        `orphan cleanup failed for ${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return removed;
}

export async function reclaimArchivedProjectRepos(
  ctx: ReclaimContext,
  input: ReclaimArchivedProjectsInput,
): Promise<string[]> {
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
    const removed = await ctx.withProjectLock(projectId, async () => {
      const projectDir = join(input.workspacesRoot, projectId);
      const baseRepoDir = join(projectDir, 'repo');
      if (!existsSync(baseRepoDir)) return false;
      await gitPrim.worktreePrune(baseRepoDir).catch(() => {});
      const linked = await gitPrim.linkedWorktreePaths(baseRepoDir).catch(() => [baseRepoDir]);
      if (linked.some((wt) => existsSync(wt))) return false;
      for (const convId of listConversationWorkspaces(input.workspacesRoot)) {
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
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.warn('[workspace-reclaim] failed to remove empty project directory', {
            projectDir,
            err: err instanceof Error ? err.message : String(err),
          });
        }
      }
      ctx.logger.workspace(`reclaimed archived project base repo ${projectId}`);
      return true;
    });
    if (removed) reclaimed.push(projectId);
  }
  return reclaimed;
}

export async function reclaimFinishedWorkspaces(
  ctx: ReclaimContext,
  input: ReclaimFinishedInput,
): Promise<string[]> {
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
      activity: await lastWorkspaceActivity(join(input.workspacesRoot, name)),
    })),
  );
  aged.sort((a, b) => a.activity - b.activity);
  const removed: string[] = [];
  for (const candidate of aged) {
    const { dir, name } = candidate;
    if (!existsSync(dir)) continue;
    if (isScratchDir(dir)) {
      rmSync(dir, { recursive: true, force: true });
      ctx.clearSkipLogs(name);
      ctx.logger.workspace(`released finished scratch folder ${name}`);
      removed.push(name);
      continue;
    }
    try {
      const dirty = await gitPrim.dirtyPaths(dir);
      let extraMeta: Record<string, unknown> | undefined;
      if (dirty.length > 0) {
        if (now - candidate.activity < dirtyGraceTtlMs) {
          ctx.logSkipOnce(
            name,
            'reclaim-dirty',
            `keeping finished workspace ${name}: worktree has uncommitted changes`,
            now,
          );
          continue;
        }
        const diffText = (await gitPrim.diffHead(dir, 15_000).catch(() => null)) ?? '';
        saveDirtyWorktreePatch({
          workspacesRoot: input.workspacesRoot,
          conversationId: name,
          diffText,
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
          ctx.logSkipOnce(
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
      ctx.clearSkipLogs(name);
      ctx.logger.workspace(
        `released finished workspace ${name}${branch === null ? '' : ` (branch ${branch} kept)`}`,
      );
      removed.push(name);
    } catch (err) {
      ctx.logger.workspace(
        `releasing finished workspace ${name} failed: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }
  return removed;
}
