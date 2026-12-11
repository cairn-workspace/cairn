import {
  type CommitIdentity,
  type GitReceipt,
  gitReceiptSchema,
  localCommitIdentity,
} from '@cairn/shared';
import { machineGitEnv } from '@cairn/shared/git';
import { gitFailureMessage, gitPrim, runGit } from './git.js';
import type { WorkspaceManager } from './workspace.js';

const META_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 480_000;

function firstPromptLine(prompt: string, sessionId: string): string {
  const line = prompt
    .split(/\r\n|\r|\n/)
    .map((part) => part.trim())
    .find((part) => part !== '');
  return line ?? `Cairn task ${sessionId}`;
}

function errorDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, ' ').trim().slice(0, 1000);
}

function missingRepository(message: string): boolean {
  return /does not exist|no such file or directory|not a git repository|repository .* not found/i.test(
    message,
  );
}

async function pushBranchNoForce(cwd: string, branch: string): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const result = await runGit(['push', '--no-force', 'origin', `${ref}:${ref}`], {
    cwd,
    env: machineGitEnv(),
    timeoutMs: PUSH_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    throw new Error(gitFailureMessage('push', result, PUSH_TIMEOUT_MS));
  }
}

async function changedFiles(cwd: string, baseBranch: string): Promise<string[]> {
  const result = await runGit(['diff', '--name-only', `refs/remotes/origin/${baseBranch}...HEAD`], {
    cwd,
    timeoutMs: META_TIMEOUT_MS,
  });
  if (result.code !== 0) {
    throw new Error(gitFailureMessage('diff', result, META_TIMEOUT_MS));
  }
  return result.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

async function buildWorkspaceGitReceipt(input: {
  cwd: string;
  branch: string;
  baseBranch: string;
  sessionId: string;
  prompt: string;
  commitIdentity: CommitIdentity | undefined;
  workspaces: WorkspaceManager;
}): Promise<GitReceipt> {
  const identity = input.commitIdentity ?? localCommitIdentity('Cairn');
  let commitError: string | null = null;
  try {
    await input.workspaces.commitAll(
      input.cwd,
      firstPromptLine(input.prompt, input.sessionId),
      identity,
    );
  } catch (error) {
    commitError = errorDetail(error);
  }

  const headSha = await gitPrim.head(input.cwd);
  const ahead = await gitPrim.countAhead(input.cwd, input.baseBranch);
  const files = ahead > 0 ? await changedFiles(input.cwd, input.baseBranch) : [];

  if (commitError !== null) {
    return gitReceiptSchema.parse({
      branch: input.branch,
      headSha,
      ahead,
      files,
      pushed: false,
      reason: 'commit_failed',
      detail: commitError,
    });
  }

  if (ahead === 0) {
    return gitReceiptSchema.parse({
      branch: input.branch,
      headSha,
      ahead,
      files,
      pushed: false,
      reason: 'no_changes',
    });
  }

  try {
    await pushBranchNoForce(input.cwd, input.branch);
    return gitReceiptSchema.parse({
      branch: input.branch,
      headSha,
      ahead,
      files,
      pushed: true,
      reason: null,
    });
  } catch (error) {
    const detail = errorDetail(error);
    return gitReceiptSchema.parse({
      branch: input.branch,
      headSha,
      ahead,
      files,
      pushed: false,
      reason: missingRepository(detail) ? 'repo_missing' : 'push_refused',
      detail,
    });
  }
}

/** Build a best-effort receipt without throwing; durability of the stream append is handled by the caller. */
export async function workspaceGitReceipt(input: {
  cwd: string;
  branch: string;
  baseBranch: string;
  sessionId: string;
  prompt: string;
  commitIdentity: CommitIdentity | undefined;
  workspaces: WorkspaceManager;
}): Promise<GitReceipt> {
  try {
    return await buildWorkspaceGitReceipt(input);
  } catch (error) {
    return gitReceiptSchema.parse({
      branch: input.branch,
      headSha: null,
      ahead: 0,
      files: [],
      pushed: false,
      reason: 'receipt_failed',
      detail: errorDetail(error),
    });
  }
}

export function repoMissingGitReceipt(input: { branch: string; detail: string }): GitReceipt {
  return gitReceiptSchema.parse({
    branch: input.branch,
    headSha: null,
    ahead: 0,
    files: [],
    pushed: false,
    reason: 'repo_missing',
    detail: input.detail.slice(0, 1000),
  });
}
