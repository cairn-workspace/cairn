import { existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type BoundGitCredentials,
  conversationBranch,
  type GitCredentialSource,
  type OarPreparingStep,
  type PreparedWorkspace,
  READONLY_EXPORT_MARKER,
  RETRY_PARKED_MARK,
  RemoteBranchDivergedError,
  type WorktreePrepareInput,
} from '@cairn/shared';
import type { DaemonLogger } from '../machine/log.js';
import { syncProjectDepsTemplate } from './deps-template.js';
import {
  GIT_NET_RETRY_DELAYS_MS,
  type GitRunResult,
  gitPrim,
  rebaseBranchOntoPublishedTip,
  rebaseCommitterEnv,
  runGit,
  withGitCredentialFallback,
  withGitNetRetries,
} from './git/index.js';
import {
  assertLocalRepoAccessible,
  hasGitRepoOrBare,
  isReadonlyExportDir,
  isWorktreeDir,
  repoLabel,
} from './paths.js';
import { removeStaleWorktree } from './reclaim.js';
import {
  applyWorktreeEnvAndIncludes,
  runWorkspaceHookStage,
  type WorkspaceEnvHooksContext,
} from './setup-env.js';

export interface PrepareWorkspaceContext extends WorkspaceEnvHooksContext {
  withProjectLock: <T>(projectId: string, fn: () => Promise<T>) => Promise<T>;
}

function createPrepareAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && reason.name === 'AbortError') return reason;
  const message =
    reason instanceof Error && reason.message !== ''
      ? `workspace preparation aborted: ${reason.message}`
      : typeof reason === 'string' && reason !== ''
        ? `workspace preparation aborted: ${reason}`
        : 'workspace preparation aborted';
  return Object.assign(new Error(message, reason !== undefined ? { cause: reason } : undefined), {
    name: 'AbortError',
  });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createPrepareAbortError(signal);
}

async function syncLocalCheckoutOrigin(
  input: WorktreePrepareInput,
): Promise<{ targetOrigin: string; localBaseSyncFailure: string | undefined }> {
  const signal = input.signal;
  throwIfAborted(signal);
  const cloneUrl = input.cloneUrl;
  let targetOrigin = cloneUrl;
  let localBaseSyncFailure: string | undefined;
  if (input.repoKind !== 'local') {
    return { targetOrigin, localBaseSyncFailure };
  }
  const localOrigin = await gitPrim.originConfigUrl(cloneUrl).catch(() => null);
  throwIfAborted(signal);
  if (localOrigin !== null && localOrigin.trim() !== '') {
    targetOrigin = localOrigin.trim();
    const fetchError = await gitPrim
      .fetch(cloneUrl, input.credentials ?? null, signal !== undefined ? { signal } : {})
      .then(() => null)
      .catch((e: unknown) => {
        if (signal?.aborted || isAbortError(e)) throw e;
        return e instanceof Error ? e.message : String(e);
      });
    throwIfAborted(signal);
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
      const signalOpt = signal !== undefined ? { signal } : {};
      if (current === syncBranch) {
        const statusRes = await runGit(['status', '--porcelain'], {
          cwd: cloneUrl,
          ...signalOpt,
        }).catch((e: unknown) => {
          if (signal?.aborted || isAbortError(e)) throw e;
          return null;
        });
        if (statusRes?.code === 0 && statusRes.stdout.trim() === '') {
          sync = await runGit(['merge', '--ff-only', `origin/${syncBranch}`], {
            cwd: cloneUrl,
            ...signalOpt,
          });
        }
      } else {
        sync = await runGit(['fetch', 'origin', `${syncBranch}:${syncBranch}`], {
          cwd: cloneUrl,
          ...signalOpt,
        });
      }
      if (sync !== null && sync.code !== 0) {
        localBaseSyncFailure = `${syncBranch} in ${cloneUrl} cannot fast-forward to origin/${syncBranch}: ${sync.stderr.trim() || sync.stdout.trim()}`;
      }
    }
  }
  return { targetOrigin, localBaseSyncFailure };
}

async function materializeReadonlyExport(
  logger: DaemonLogger,
  baseRepoDir: string,
  convDir: string,
  branch: string,
  defaultBranch: string,
  signal?: AbortSignal,
  onFreshCreate?: () => void,
): Promise<boolean> {
  throwIfAborted(signal);
  const marker = join(convDir, READONLY_EXPORT_MARKER);
  if (isReadonlyExportDir(convDir)) {
    const now = new Date();
    utimesSync(marker, now, now);
    logger.workspace('Readonly export reused');
    return true;
  }
  onFreshCreate?.();
  if (isWorktreeDir(convDir) && !isReadonlyExportDir(convDir)) await removeStaleWorktree(convDir);
  if (existsSync(convDir)) rmSync(convDir, { recursive: true, force: true });
  await gitPrim.worktreePrune(baseRepoDir);
  if (await gitPrim.hasLocalBranch(baseRepoDir, branch)) {
    await gitPrim.branchDelete(baseRepoDir, branch);
  }
  if (!(await gitPrim.hasRemoteBranch(baseRepoDir, defaultBranch))) {
    throw new Error(`remote has no base branch (origin/${defaultBranch} missing)`);
  }
  throwIfAborted(signal);
  mkdirSync(convDir, { recursive: true });
  await gitPrim.exportTree(baseRepoDir, `origin/${defaultBranch}`, convDir, signal);
  writeFileSync(marker, `readonly export of origin/${defaultBranch}\n`);
  logger.workspace(`Readonly export (origin/${defaultBranch}, no git metadata)`);
  return false;
}

async function localBranchHoldsUnpublishedWork(
  logger: DaemonLogger,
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
    logger.workspace(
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

async function reconcileReusedWorktree(
  logger: DaemonLogger,
  baseRepoDir: string,
  convDir: string,
  branch: string,
  defaultBranch: string,
): Promise<void> {
  if (!(await gitPrim.hasRemoteBranch(baseRepoDir, branch))) return;
  const current = await gitPrim.currentBranch(convDir);
  const remoteAhead = await gitPrim.countRemoteAhead(baseRepoDir, branch);
  const remoteTip =
    remoteAhead > 0 ? await gitPrim.resolveRef(baseRepoDir, `refs/remotes/origin/${branch}`) : null;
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
    const switched = await gitPrim.checkoutResetBranch(convDir, branch, remoteTip);
    if (!switched) throw new RemoteBranchDivergedError(branch);
    await gitPrim.recordPublishedTip(baseRepoDir, branch, remoteTip, branch);
    logger.workspace(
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
      branch,
    );
    if (staleRemote) {
      logger.workspace(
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
      await gitPrim.recordPublishedTip(baseRepoDir, branch, remoteTip, branch);
      logger.workspace(
        `Reused worktree rebased onto the published tip (origin/${branch} moved +${remoteAhead})`,
      );
    }
  } else if ((await gitPrim.readPublishedTip(baseRepoDir, branch, branch)) === null) {
    const remoteCurrent = await gitPrim.resolveRef(baseRepoDir, `refs/remotes/origin/${branch}`);
    if (remoteCurrent !== null) {
      await gitPrim.recordPublishedTip(baseRepoDir, branch, remoteCurrent, branch);
    }
  }
}

export async function prepareWorktreeWorkspace(
  ctx: PrepareWorkspaceContext,
  input: WorktreePrepareInput,
): Promise<PreparedWorkspace> {
  const signal = input.signal;
  throwIfAborted(signal);
  const cloneUrl = input.cloneUrl;
  const branch = input.branch ?? conversationBranch(input.conversationId);
  const convDir = join(input.workspacesRoot, input.conversationId);
  let lastStep: OarPreparingStep | undefined;
  const emitStep = (step: OarPreparingStep): void => {
    if (lastStep === step || signal?.aborted) return;
    lastStep = step;
    input.onPreparingStep?.(step);
  };

  emitStep('fetching');
  if (input.repoKind === 'local') {
    await assertLocalRepoAccessible(cloneUrl);
  }
  throwIfAborted(signal);

  const runInsideLock = async (): Promise<PreparedWorkspace> => {
    throwIfAborted(signal);
    const baseRepoDir = join(input.workspacesRoot, input.projectId, 'repo');
    let createdFreshConvDir = false;
    let createdFreshBaseRepo = false;
    let keepLocalBranch = false;
    const signalOpt = signal !== undefined ? { signal } : {};

    try {
      const { targetOrigin, localBaseSyncFailure } = await syncLocalCheckoutOrigin(input);
      if (localBaseSyncFailure !== undefined) {
        ctx.logger.workspace(
          `Local checkout not synced (task still branches from origin/${input.baseBranch ?? 'default'} of the remote): ${localBaseSyncFailure}`,
        );
      }
      throwIfAborted(signal);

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
        throwIfAborted(signal);
        const source = await withGitCredentialFallback(
          (cred) => {
            let attempt = 0;
            return withGitNetRetries(() => {
              if (attempt > 0) {
                ctx.logger.workspace(
                  `git ${what} network retry ${attempt}/${GIT_NET_RETRY_DELAYS_MS.length} after ${GIT_NET_RETRY_DELAYS_MS[attempt - 1]}ms`,
                );
              }
              attempt++;
              return op(cred);
            }, signal);
          },
          activeCredentials,
          {
            what,
            allowMachineFallback: credFallback,
            ...(refreshCredentials !== undefined ? { refresh: refreshCredentials } : {}),
            ...(signal !== undefined ? { signal } : {}),
            onFallback: (reason) => {
              onFallback?.(reason);
              ctx.logger.workspace(
                `git ${what} auth failed (per-step token), retrying with machine credentials: ${reason}`,
              );
            },
          },
        );
        if (source === 'machine') credentialSource = 'machine';
        return source;
      };
      if (!hasGitRepoOrBare(baseRepoDir)) {
        createdFreshBaseRepo = true;
        const label = repoLabel(cloneUrl);
        const defaultBranchGuess = 'main';
        ctx.logger.workspace(`Cloning ${label} (branch: ${defaultBranchGuess})`);
        await runNet(
          'clone',
          (cred) => {
            if (existsSync(baseRepoDir)) rmSync(baseRepoDir, { recursive: true, force: true });
            const partial = process.env.CAIRN_GIT_PARTIAL_CLONE === '0' ? false : undefined;
            return gitPrim.clone(cloneUrl, baseRepoDir, cred, {
              bare: true,
              ...(partial !== undefined ? { partial } : {}),
              ...signalOpt,
            });
          },
          () => rmSync(baseRepoDir, { recursive: true, force: true }),
        );
        if (targetOrigin !== cloneUrl) {
          await gitPrim.setRemoteUrl(baseRepoDir, targetOrigin);
          await runNet('fetch', (cred) => gitPrim.fetch(baseRepoDir, cred, signalOpt));
          await runNet('set-head', (cred) => gitPrim.remoteSetHeadAuto(baseRepoDir, cred, signal));
        } else {
          await runNet('fetch', (cred) => gitPrim.fetch(baseRepoDir, cred, signalOpt));
        }
      } else {
        const origin = await gitPrim.originConfigUrl(baseRepoDir);
        const retargeted = origin !== null && origin !== targetOrigin;
        if (retargeted) {
          await gitPrim.setRemoteUrl(baseRepoDir, targetOrigin);
          ctx.logger.workspace('Repo origin re-pointed to the project clone URL');
        }
        await runNet('fetch', (cred) => gitPrim.fetch(baseRepoDir, cred, signalOpt));
        if (retargeted) {
          await runNet('set-head', (cred) => gitPrim.remoteSetHeadAuto(baseRepoDir, cred, signal));
        }
      }
      throwIfAborted(signal);
      const defaultBranch = input.baseBranch ?? (await gitPrim.remoteDefaultBranch(baseRepoDir));
      if (input.readonly === true) {
        emitStep('worktree');
        throwIfAborted(signal);
        const reused = await materializeReadonlyExport(
          ctx.logger,
          baseRepoDir,
          convDir,
          branch,
          defaultBranch,
          signal,
          () => {
            createdFreshConvDir = true;
          },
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
        emitStep('worktree');
        throwIfAborted(signal);
        await reconcileReusedWorktree(ctx.logger, baseRepoDir, convDir, branch, defaultBranch);
        ctx.logger.workspace('Worktree reused');
        emitStep('dependencies');
        throwIfAborted(signal);
        const hooks = await runWorkspaceHookStage(
          ctx,
          convDir,
          'resume',
          input.hookCredentials === undefined ? input.credentials : input.hookCredentials,
          input.env,
          signal,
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
      emitStep('worktree');
      throwIfAborted(signal);
      createdFreshConvDir = true;
      if (existsSync(convDir)) rmSync(convDir, { recursive: true, force: true });
      await gitPrim.worktreePrune(baseRepoDir);
      const remoteHas = await gitPrim.hasRemoteBranch(baseRepoDir, branch);
      const localHas = await gitPrim.hasLocalBranch(baseRepoDir, branch);
      if (!(await gitPrim.hasRemoteBranch(baseRepoDir, defaultBranch)) && !remoteHas) {
        throw new Error(`remote has no base branch (origin/${defaultBranch} missing)`);
      }
      const publishedRef = remoteHas ? `origin/${branch}` : `origin/${defaultBranch}`;
      keepLocalBranch =
        localHas &&
        (await localBranchHoldsUnpublishedWork(
          ctx.logger,
          baseRepoDir,
          branch,
          publishedRef,
          defaultBranch,
        ));
      if (localHas && !keepLocalBranch) await gitPrim.branchDelete(baseRepoDir, branch);
      const base = keepLocalBranch ? null : publishedRef;
      throwIfAborted(signal);
      await gitPrim.worktreeAdd(baseRepoDir, branch, convDir, base, signal);
      throwIfAborted(signal);
      if (remoteHas && !keepLocalBranch) {
        const remoteTip = await gitPrim.resolveRef(baseRepoDir, `refs/remotes/origin/${branch}`);
        if (remoteTip !== null) {
          await gitPrim.recordPublishedTip(baseRepoDir, branch, remoteTip, branch);
        }
      }
      ctx.logger.workspace(
        `Worktree added (${branch} from ${base ?? `local ${branch}, ahead of ${publishedRef}`})`,
      );
      const { copiedIncludeFiles, linkedSharedDirectories } = await applyWorktreeEnvAndIncludes(
        ctx.logger,
        {
          sourceDir: input.repoKind === 'local' ? cloneUrl : baseRepoDir,
          convDir,
          workspacesRoot: input.workspacesRoot,
          projectId: input.projectId,
          ...(input.sharedDirectories !== undefined
            ? { sharedDirectories: input.sharedDirectories }
            : {}),
          ...signalOpt,
          onBeforeDependencies: () => emitStep('dependencies'),
        },
      );
      emitStep('dependencies');
      throwIfAborted(signal);
      const hookCredentials =
        input.hookCredentials === undefined ? input.credentials : input.hookCredentials;
      if (input.waitForSetup === false) {
        const setupPending = runWorkspaceHookStage(
          ctx,
          convDir,
          'setup',
          hookCredentials,
          input.env,
          signal,
        ).then(() => undefined);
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
      const hooks = await runWorkspaceHookStage(
        ctx,
        convDir,
        'setup',
        hookCredentials,
        input.env,
        signal,
      );
      throwIfAborted(signal);
      if (process.env.CAIRN_DISABLE_DEPS_TEMPLATE !== '1') {
        await syncProjectDepsTemplate({
          workspacesRoot: input.workspacesRoot,
          projectId: input.projectId,
          worktreeDir: convDir,
          ...signalOpt,
        }).catch((error: unknown) => {
          if (signal?.aborted || isAbortError(error)) throw error;
          return false;
        });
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
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        if (createdFreshConvDir && existsSync(convDir)) {
          try {
            await removeStaleWorktree(convDir);
          } catch {
            rmSync(convDir, { recursive: true, force: true });
          }
          if (hasGitRepoOrBare(baseRepoDir)) {
            await gitPrim.worktreePrune(baseRepoDir).catch(() => {});
            if (!keepLocalBranch) {
              await gitPrim.branchDelete(baseRepoDir, branch).catch(() => {});
            }
          }
        }
        if (createdFreshBaseRepo && !hasGitRepoOrBare(baseRepoDir) && existsSync(baseRepoDir)) {
          rmSync(baseRepoDir, { recursive: true, force: true });
        }
      }
      throw error;
    }
  };

  let enteredLock = false;
  const guarded = ctx.withProjectLock(input.projectId, async () => {
    throwIfAborted(signal);
    enteredLock = true;
    return await runInsideLock();
  });
  if (signal === undefined) return guarded;
  return await new Promise<PreparedWorkspace>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled || enteredLock) return;
      settled = true;
      guarded.catch(() => {});
      reject(createPrepareAbortError(signal));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    guarded.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}
