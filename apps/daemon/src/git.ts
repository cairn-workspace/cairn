import {
  commitEnv,
  GIT_NET_RETRY_DELAYS_MS,
  type GitCredentialFallbackOpts,
  type GitFallbackReason,
  GitPushHookError,
  gitCredentialEnv,
  machineGitEnv,
  removeWorktree,
  withGitCredentialFallback,
  withGitNetRetries,
} from '@cairn/shared/git';
import {
  type GitRunResult,
  gitFailureMessage,
  isTaskOwnedBranch,
  PUBLISHED_BRANCH_REF_PREFIX,
  publishedBranchRef,
  runGit,
  runGitOk,
  TASK_BRANCH_PREFIX,
} from './git/exec.js';
import { gitInspectPrim } from './git/inspect.js';
import {
  gitPublishPrim,
  landGitSquash,
  rebaseBranchOntoPublishedTip,
  rebaseCommitterEnv,
} from './git/publish.js';
import { bindGitWorktreeDispatch, gitWorktreePrim } from './git/worktree.js';

export {
  commitEnv,
  GIT_NET_RETRY_DELAYS_MS,
  type GitCredentialFallbackOpts,
  type GitFallbackReason,
  GitPushHookError,
  type GitRunResult,
  gitCredentialEnv,
  gitFailureMessage,
  isTaskOwnedBranch,
  landGitSquash,
  machineGitEnv,
  PUBLISHED_BRANCH_REF_PREFIX,
  publishedBranchRef,
  rebaseBranchOntoPublishedTip,
  rebaseCommitterEnv,
  removeWorktree,
  runGit,
  runGitOk,
  TASK_BRANCH_PREFIX,
  withGitCredentialFallback,
  withGitNetRetries,
};

export const gitPrim = {
  ...gitInspectPrim,
  ...gitWorktreePrim,
  ...gitPublishPrim,
};

bindGitWorktreeDispatch(gitPrim);
