import {
  commitEnv,
  GIT_NET_RETRY_DELAYS_MS,
  type GitCredentialFallbackOpts,
  type GitFallbackReason,
  gitCredentialEnv,
  machineGitEnv,
  withGitCredentialFallback,
  withGitNetRetries,
} from '@cairn/shared/git';
import {
  type GitRunResult,
  gitFailureMessage,
  isTaskOwnedBranch,
  runGit,
  runGitOk,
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
  type GitRunResult,
  gitCredentialEnv,
  gitFailureMessage,
  isTaskOwnedBranch,
  landGitSquash,
  machineGitEnv,
  rebaseBranchOntoPublishedTip,
  rebaseCommitterEnv,
  runGit,
  runGitOk,
  withGitCredentialFallback,
  withGitNetRetries,
};

export const gitPrim = {
  ...gitInspectPrim,
  ...gitWorktreePrim,
  ...gitPublishPrim,
};

bindGitWorktreeDispatch(gitPrim);
