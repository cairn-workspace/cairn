import {
  type BoundGitCredentials,
  type CommitIdentity,
  type GitReceipt,
  localCommitIdentity,
  localMergeRef,
  type ProjectLandingMode,
  shipObjectsRef,
} from '@cairn/shared';
import { gitFailureMessage, gitPrim, landGitSquash, runGit, runGitOk } from '../git/index.js';
import type { WorkspaceManager } from '../index.js';
import { landLocalMerge } from '../local-merge.js';

import {
  type ActiveWorkspaceShipContext,
  formatCustomShipDetail,
  settleCustomShipOutcome,
} from './custom-ship.js';
import {
  changedFiles,
  errorDetail,
  META_TIMEOUT_MS,
  missingRepository,
  PUSH_TIMEOUT_MS,
  pushBranchNoForce,
  receiptOf,
  receiptSubject,
  runRemoteGit,
} from './remote-git.js';
import {
  buildLocalMergeCommitIfNeeded,
  isProtectedBranch,
  isWorktreeClean,
  LOCAL_OWNER_DIRTY_SHIP_REFUSAL,
  listRemoteHeadRefs,
  resolveRemoteShipLanding,
} from './remote-landing.js';

export type WorkspaceGitReceiptInput = {
  cwd: string;
  branch: string;
  baseBranch: string;
  projectId?: string | undefined;
  localPath?: string | undefined;
  landingMode?: ProjectLandingMode | undefined;
  sessionId: string;
  prompt: string;
  taskTitle?: string | undefined;
  commitIdentity: CommitIdentity | undefined;
  workspaces: WorkspaceManager;
  ship?: ActiveWorkspaceShipContext | undefined;
  credentials?: BoundGitCredentials | null | undefined;
  refreshCredentials?: (() => Promise<BoundGitCredentials>) | undefined;
};

export async function buildWorkspaceGitReceipt(
  input: WorkspaceGitReceiptInput,
): Promise<GitReceipt> {
  const identity = input.commitIdentity ?? localCommitIdentity('Cairn');
  if (
    input.ship !== undefined &&
    input.localPath !== undefined &&
    !input.ship.spec.customInstruction &&
    !(await isWorktreeClean(input.localPath))
  ) {
    const headSha = await gitPrim.head(input.cwd);
    const ahead = await gitPrim.countAhead(input.cwd, input.baseBranch);
    return receiptOf({
      branch: input.branch,
      headSha,
      ahead,
      files: [],
      pushed: false,
      reason: null,
      detail: 'owner local checkout is dirty; refused merge without changes',
      ship: {
        state: 'failed',
        target: input.ship.spec.targetBranch,
        ...(headSha !== null ? { headSha } : {}),
        reason: LOCAL_OWNER_DIRTY_SHIP_REFUSAL,
        at: Date.now(),
      },
    });
  }
  let commitError: string | null = null;
  try {
    await input.workspaces.commitAll(input.cwd, receiptSubject(input), identity);
  } catch (error) {
    commitError = errorDetail(error);
  }

  const headSha = await gitPrim.head(input.cwd);
  const ahead = await gitPrim.countAhead(input.cwd, input.baseBranch);
  const readFiles = async (): Promise<{ files: string[]; note: string | null }> => {
    if (ahead === 0) return { files: [], note: null };
    try {
      return { files: await changedFiles(input.cwd, input.baseBranch), note: null };
    } catch (error) {
      return { files: [], note: `file list unavailable: ${errorDetail(error)}` };
    }
  };

  if (ahead === 0 && input.ship === undefined) {
    return receiptOf({
      branch: input.branch,
      headSha,
      ahead,
      files: [],
      pushed: false,
      reason: commitError === null ? 'no_changes' : 'commit_failed',
      ...(commitError !== null ? { detail: `auto-commit failed: ${commitError}` } : {}),
    });
  }
  let cachedFiles: { files: string[]; note: string | null } | undefined;
  if (input.ship === undefined && commitError === null && ahead > 0) {
    cachedFiles = await readFiles();
    if (cachedFiles.files.length === 0 && cachedFiles.note === null) {
      return receiptOf({
        branch: input.branch,
        headSha,
        ahead,
        files: [],
        pushed: false,
        reason: 'no_changes',
      });
    }
  }

  if (headSha !== null) {
    await runGit(['update-ref', `refs/heads/${input.branch}`, headSha], {
      cwd: input.cwd,
      timeoutMs: META_TIMEOUT_MS,
    });
  }

  if (input.ship !== undefined) {
    const targetBranch = input.ship.spec.targetBranch;
    const at = Date.now();

    if (input.localPath !== undefined && !input.ship.spec.customInstruction) {
      if (headSha === null) {
        return receiptOf({
          branch: input.branch,
          headSha: null,
          ahead: 0,
          files: [],
          pushed: false,
          reason: 'commit_failed',
          ship: { state: 'failed', target: targetBranch, reason: '未找到可合并的提交。', at },
        });
      }
      if (!(await isWorktreeClean(input.localPath))) {
        return receiptOf({
          branch: input.branch,
          headSha,
          ahead,
          files: [],
          pushed: false,
          reason: null,
          ship: {
            state: 'failed',
            target: targetBranch,
            headSha,
            reason: LOCAL_OWNER_DIRTY_SHIP_REFUSAL,
            at,
          },
        });
      }
      if (await isProtectedBranch(input.localPath, targetBranch)) {
        return receiptOf({
          branch: input.branch,
          headSha,
          ahead,
          files: [],
          pushed: false,
          reason: null,
          ship: {
            state: 'failed',
            target: targetBranch,
            headSha,
            reason: `分支 ${targetBranch} 开启了分支保护，拒绝直接合并。`,
            at,
          },
        });
      }
      const { files } = await readFiles();
      const stagingRef = shipObjectsRef(input.ship.spec.shipId);
      const staged = await runRemoteGit(
        ['push', '--no-force', 'origin', `${headSha}:${stagingRef}`],
        {
          cwd: input.cwd,
          what: 'push',
          credentials: input.credentials,
          refreshCredentials: input.refreshCredentials,
          timeoutMs: PUSH_TIMEOUT_MS,
        },
      );
      if (staged.code !== 0) {
        return receiptOf({
          branch: input.branch,
          headSha,
          ahead,
          files,
          pushed: false,
          reason: 'push_refused',
          ship: {
            state: 'failed',
            target: targetBranch,
            headSha,
            reason: gitFailureMessage('push', staged, PUSH_TIMEOUT_MS),
            at,
          },
        });
      }
      try {
        const baseSha = await runGitOk(['rev-parse', `refs/heads/${targetBranch}`], {
          cwd: input.localPath,
          timeoutMs: META_TIMEOUT_MS,
        });
        const built = await buildLocalMergeCommitIfNeeded({
          localPath: input.localPath,
          baseSha,
          headSha,
          message: receiptSubject(input),
          identity,
        });
        if (!('commit' in built)) {
          return receiptOf({
            branch: input.branch,
            headSha,
            ahead,
            files,
            pushed: false,
            reason: null,
            ship: { state: 'failed', target: targetBranch, headSha, reason: built.reason, at },
          });
        }
        const currentBranch = (await gitPrim.currentBranch(input.localPath)) ?? '';
        const landed = await landGitSquash({
          dir: input.localPath,
          branch: targetBranch,
          currentBranch,
          base: baseSha,
          commit: built.commit,
          receipt: localMergeRef(input.ship.spec.shipId),
        });
        if (landed !== 'landed') {
          return receiptOf({
            branch: input.branch,
            headSha,
            ahead,
            files,
            pushed: false,
            reason: null,
            ship: {
              state: 'failed',
              target: targetBranch,
              headSha,
              reason:
                landed === 'dirty'
                  ? LOCAL_OWNER_DIRTY_SHIP_REFUSAL
                  : '目标分支在合并时发生变化，请重试。',
              at,
            },
          });
        }
        return receiptOf({
          branch: targetBranch,
          headSha: built.commit,
          ahead: 0,
          files,
          pushed: true,
          reason: null,
          detail: `merged into ${targetBranch}`,
          ship: {
            state: 'shipped',
            target: targetBranch,
            headSha: built.commit,
            at,
          },
        });
      } finally {
        await runGit(['update-ref', '-d', stagingRef], {
          cwd: input.localPath,
          timeoutMs: META_TIMEOUT_MS,
        }).catch(() => {});
      }
    }

    const { files } = await readFiles();
    const customOutcome = input.ship.spec.customInstruction
      ? await settleCustomShipOutcome(input.cwd, input.ship.startedAt)
      : null;
    const afterRefs = await listRemoteHeadRefs(
      input.cwd,
      input.credentials,
      input.refreshCredentials,
    );
    const landed = await resolveRemoteShipLanding({
      cwd: input.cwd,
      taskBranch: input.branch,
      targetBranch,
      customInstruction: input.ship.spec.customInstruction,
      headSha,
      beforeRefs: input.ship.beforeRefs,
      afterRefs,
      customOutcome,
      credentials: input.credentials,
      refreshCredentials: input.refreshCredentials,
    });
    if (landed !== null) {
      return receiptOf({
        branch: landed.branch,
        headSha: landed.headSha,
        ahead: 0,
        files,
        pushed: true,
        reason: null,
        ship: {
          state: 'shipped',
          target: landed.branch,
          headSha: landed.headSha,
          at,
        },
      });
    }

    let taskPushError: string | null = null;
    if (headSha !== null && afterRefs.get(input.branch) !== headSha) {
      try {
        await pushBranchNoForce(
          input.cwd,
          input.branch,
          input.credentials ?? null,
          input.refreshCredentials,
        );
      } catch (error) {
        taskPushError = errorDetail(error);
      }
    }
    const finalRefs = await listRemoteHeadRefs(
      input.cwd,
      input.credentials,
      input.refreshCredentials,
    );
    const remoteTaskSha = finalRefs.get(input.branch) ?? null;
    const finalHeadSha = headSha ?? remoteTaskSha;
    const taskPushed = remoteTaskSha !== null;
    const detail = input.ship.spec.customInstruction
      ? formatCustomShipDetail(customOutcome)
      : taskPushError !== null
        ? `push failed: ${taskPushError}`
        : undefined;
    const failReason = input.ship.spec.customInstruction
      ? '自定义合并指令执行后远端目标分支未更新。'
      : `未能直接推送到 ${targetBranch}，已推送任务分支 ${input.branch}。`;
    return receiptOf({
      branch: input.branch,
      headSha: headSha ?? remoteTaskSha,
      ahead: Math.max(ahead, 1),
      files,
      pushed: taskPushed,
      reason: taskPushed ? null : 'push_refused',
      ...(taskPushError !== null ? { detail: `push failed: ${taskPushError}` } : {}),
      ship: {
        state: 'failed',
        reasonCode: input.ship.spec.customInstruction
          ? 'custom_instruction_no_update'
          : 'direct_push_failed',
        target: taskPushed ? input.branch : targetBranch,
        ...(finalHeadSha !== null ? { headSha: finalHeadSha } : {}),
        reason: failReason,
        ...(detail !== undefined ? { detail } : {}),
        at,
      },
    });
  }

  let pushError: string | null = null;
  try {
    await pushBranchNoForce(
      input.cwd,
      input.branch,
      input.credentials ?? null,
      input.refreshCredentials,
    );
  } catch (error) {
    pushError = errorDetail(error);
  }
  const { files, note } = cachedFiles ?? (await readFiles());
  const notes = [
    commitError !== null ? `auto-commit failed: ${commitError}` : null,
    pushError !== null ? `push failed: ${pushError}` : null,
    note,
  ].filter((part): part is string => part !== null);
  const detail = notes.length > 0 ? notes.join('; ') : undefined;

  if (pushError !== null) {
    return receiptOf({
      branch: input.branch,
      headSha,
      ahead,
      files,
      pushed: false,
      reason:
        commitError !== null
          ? 'commit_failed'
          : missingRepository(pushError)
            ? 'repo_missing'
            : 'push_refused',
      detail,
    });
  }

  if (
    commitError === null &&
    input.landingMode === 'main' &&
    input.localPath !== undefined &&
    headSha !== null
  ) {
    let fallbackReason: string | null = null;
    try {
      if (await isProtectedBranch(input.localPath, input.baseBranch)) {
        fallbackReason = `protected branch ${input.baseBranch}`;
      } else {
        const judgedBase = await runGitOk(
          ['rev-parse', `refs/remotes/origin/${input.baseBranch}`],
          {
            cwd: input.cwd,
            timeoutMs: META_TIMEOUT_MS,
          },
        );
        const merged = await landLocalMerge(input.localPath, {
          projectId: input.projectId ?? input.sessionId,
          buildId: input.sessionId,
          workBranch: input.branch,
          defaultBranch: input.baseBranch,
          judgedBase,
          judgedHead: headSha,
          message: receiptSubject(input),
          identity,
        });
        if (merged.outcome === 'merged') {
          const mergedNotes = [note, `merged into ${input.baseBranch}`].filter(
            (part): part is string => part !== null,
          );
          return receiptOf({
            branch: input.baseBranch,
            headSha: merged.commit,
            ahead,
            files,
            pushed: true,
            reason: null,
            detail: mergedNotes.join('; '),
          });
        }
        fallbackReason = merged.reason;
      }
    } catch (error) {
      fallbackReason = errorDetail(error);
    }
    const fallbackNotes = [
      note,
      `fell back to branch ${input.branch}: ${fallbackReason ?? 'could not merge into main'}`,
    ].filter((part): part is string => part !== null);
    return receiptOf({
      branch: input.branch,
      headSha,
      ahead,
      files,
      pushed: true,
      reason: null,
      detail: fallbackNotes.join('; '),
    });
  }
  return receiptOf({
    branch: input.branch,
    headSha,
    ahead,
    files,
    pushed: true,
    reason: commitError !== null ? 'commit_failed' : null,
    detail,
  });
}
