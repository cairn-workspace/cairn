import {
  type CommitIdentity,
  GIT_RECEIPT_MAX_FILES,
  type GitReceipt,
  gitReceiptSchema,
  localCommitIdentity,
  type ProjectLandingMode,
  type StreamAppendRequest,
  type StreamRecordInput,
} from '@cairn/shared';
import { machineGitEnv } from '@cairn/shared/git';
import { gitFailureMessage, gitPrim, runGit, runGitOk, withGitNetRetries } from './git.js';
import { landLocalMerge } from './local-merge.js';
import { MachineApiError } from './machine-client.js';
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
  await withGitNetRetries(async () => {
    const result = await runGit(['push', '--no-force', 'origin', `${ref}:${ref}`], {
      cwd,
      env: machineGitEnv(),
      timeoutMs: PUSH_TIMEOUT_MS,
    });
    if (result.code !== 0) {
      throw new Error(gitFailureMessage('push', result, PUSH_TIMEOUT_MS));
    }
  });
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

/** Cut `files` to the schema bound and count what was cut, so a long list never invalidates the receipt. */
function boundedFiles(files: readonly string[]): { files: string[]; omittedFiles?: number } {
  if (files.length <= GIT_RECEIPT_MAX_FILES) return { files: [...files] };
  return {
    files: files.slice(0, GIT_RECEIPT_MAX_FILES),
    omittedFiles: files.length - GIT_RECEIPT_MAX_FILES,
  };
}

function receiptOf(input: {
  branch: string;
  headSha: string | null;
  ahead: number;
  files: readonly string[];
  pushed: boolean;
  reason: GitReceipt['reason'];
  detail?: string | undefined;
}): GitReceipt {
  return gitReceiptSchema.parse({
    branch: input.branch,
    headSha: input.headSha,
    ahead: input.ahead,
    ...boundedFiles(input.files),
    pushed: input.pushed,
    reason: input.reason,
    ...(input.detail !== undefined ? { detail: input.detail.slice(0, 2000) } : {}),
  });
}

async function isProtectedBranch(localPath: string, branch: string): Promise<boolean> {
  const configured = await runGit(['config', '--bool', '--get', `branch.${branch}.protected`], {
    cwd: localPath,
    timeoutMs: META_TIMEOUT_MS,
  });
  if (configured.code === 0 && configured.stdout.trim() === 'true') return true;
  const denyCurrent = await runGit(['config', '--get', 'receive.denyCurrentBranch'], {
    cwd: localPath,
    timeoutMs: META_TIMEOUT_MS,
  });
  return denyCurrent.code === 0 && denyCurrent.stdout.trim().toLowerCase() === 'refuse';
}

async function buildWorkspaceGitReceipt(input: {
  cwd: string;
  branch: string;
  baseBranch: string;
  projectId?: string | undefined;
  localPath?: string | undefined;
  landingMode?: ProjectLandingMode | undefined;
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
  const readFiles = async (): Promise<{ files: string[]; note: string | null }> => {
    if (ahead === 0) return { files: [], note: null };
    try {
      return { files: await changedFiles(input.cwd, input.baseBranch), note: null };
    } catch (error) {
      return { files: [], note: `file list unavailable: ${errorDetail(error)}` };
    }
  };

  if (ahead === 0) {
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

  // Keep `refs/heads/${input.branch}` aligned with the worktree's `HEAD` (which `headSha`, `ahead`,
  // and `changedFiles` all inspect) so both `pushBranchNoForce` and `landLocalMerge` operate on the
  // exact commit judged above even if the worker committed on a custom sub-branch inside its worktree.
  if (headSha !== null) {
    await runGit(['update-ref', `refs/heads/${input.branch}`, headSha], {
      cwd: input.cwd,
      timeoutMs: META_TIMEOUT_MS,
    });
  }

  // Commits that already exist are pushed even when the auto-commit of leftovers failed: the
  // outcome of the push is decided here and never revisited by receipt validation.
  let pushError: string | null = null;
  try {
    await pushBranchNoForce(input.cwd, input.branch);
  } catch (error) {
    pushError = errorDetail(error);
  }
  const { files, note } = await readFiles();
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
  // Pushed, but a failed auto-commit means leftovers stayed behind: say so in the reason.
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
          message: firstPromptLine(input.prompt, input.sessionId),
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

/** Build a best-effort receipt without throwing; durability of the stream append is handled by the caller. */
export async function workspaceGitReceipt(input: {
  cwd: string;
  branch: string;
  baseBranch: string;
  projectId?: string | undefined;
  localPath?: string | undefined;
  landingMode?: ProjectLandingMode | undefined;
  sessionId: string;
  prompt: string;
  commitIdentity: CommitIdentity | undefined;
  workspaces: WorkspaceManager;
}): Promise<GitReceipt> {
  try {
    return await buildWorkspaceGitReceipt(input);
  } catch (error) {
    return receiptOf({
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

function sequenceFields(error: unknown): { reason?: string; expectedSeq?: number } | null {
  if (!(error instanceof MachineApiError) || error.status !== 409) return null;
  try {
    const body: unknown = JSON.parse(error.body);
    if (typeof body !== 'object' || body === null) return null;
    const fields = body as { reason?: string; code?: string; expectedSeq?: number };
    const kind = fields.reason ?? fields.code;
    // Typed session rejections (session_closed, stale or future epoch) are final, not a gap.
    if (kind !== 'stream_sequence_gap' && kind !== 'stream_sequence_conflict') return null;
    return fields;
  } catch {
    return /stream_sequence_gap/.test(error.body)
      ? {}
      : /stream_sequence_conflict/.test(error.body)
        ? { reason: 'stream_sequence_conflict' }
        : null;
  }
}

/**
 * Append one record at the epoch's next free oarSeq. A fresh epoch takes seq 0; a re-delivered
 * epoch that already holds records answers a conflict, and an append far past the end answers a
 * gap that names the next free seq.
 */
export async function appendAtNextOarSeq(
  append: (input: StreamAppendRequest) => Promise<unknown>,
  input: { sessionId: string; runEpoch: number; record: Omit<StreamRecordInput, 'oarSeq'> },
): Promise<void> {
  const attempt = (oarSeq: number) =>
    append({
      sessionId: input.sessionId,
      runEpoch: input.runEpoch,
      records: [{ ...input.record, oarSeq }],
    });
  let oarSeq = 0;
  for (let tries = 0; tries < 4; tries += 1) {
    try {
      await attempt(oarSeq);
      return;
    } catch (error) {
      const fields = sequenceFields(error);
      if (fields === null) throw error;
      if (fields.expectedSeq !== undefined && fields.expectedSeq !== oarSeq) {
        oarSeq = fields.expectedSeq;
      } else {
        oarSeq = Number.MAX_SAFE_INTEGER;
      }
    }
  }
  throw new Error(`no free oarSeq for session ${input.sessionId} epoch ${input.runEpoch}`);
}
