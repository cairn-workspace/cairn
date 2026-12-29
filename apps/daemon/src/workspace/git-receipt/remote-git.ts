import {
  type BoundGitCredentials,
  GIT_RECEIPT_MAX_FILES,
  type GitReceipt,
  gitReceiptSchema,
  type TaskShip,
  taskCommitSubject,
} from '@cairn/shared';
import {
  gitCredentialEnv,
  isGitAuthFailure,
  isPushRejectedNoFastForward,
  machineGitEnv,
  withGitCredentialFallback,
} from '@cairn/shared/git';
import {
  gitFailureMessage,
  gitPrim,
  isTaskOwnedBranch,
  runGit,
  withGitNetRetries,
} from '../git/index.js';

export const META_TIMEOUT_MS = 30_000;

export const PUSH_TIMEOUT_MS = 480_000;

export function receiptSubject(input: {
  taskTitle?: string | undefined;
  prompt: string;
  sessionId: string;
}): string {
  return taskCommitSubject({
    title: input.taskTitle,
    prompt: input.prompt,
    sessionId: input.sessionId,
  });
}

export function errorDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, ' ').trim().slice(0, 1000);
}

export function missingRepository(message: string): boolean {
  return /does not exist|no such file or directory|not a git repository|repository .* not found/i.test(
    message,
  );
}

export async function pushBranchNoForce(
  cwd: string,
  branch: string,
  credentials: BoundGitCredentials | null = null,
  refreshCredentials?: () => Promise<BoundGitCredentials>,
): Promise<void> {
  const ref = `refs/heads/${branch}`;
  const local = await gitPrim.resolveRef(cwd, ref);
  await withGitCredentialFallback(
    (cred) =>
      withGitNetRetries(async () => {
        const env = cred ? gitCredentialEnv(cred) : machineGitEnv();
        const result = await runGit(['push', '--no-force', 'origin', `${ref}:${ref}`], {
          cwd,
          env,
          timeoutMs: PUSH_TIMEOUT_MS,
        });
        if (result.code === 0) {
          if (local !== null) await gitPrim.recordPublishedTip(cwd, branch, local, branch);
          return;
        }
        const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
        if (
          local !== null &&
          isTaskOwnedBranch(branch, branch) &&
          isPushRejectedNoFastForward(output)
        ) {
          const lease = await gitPrim.readPublishedTip(cwd, branch, branch);
          if (lease !== null && lease !== local) {
            const leased = await runGit(
              [
                'push',
                `--force-with-lease=${ref}:${lease}`,
                '--end-of-options',
                'origin',
                `${ref}:${ref}`,
              ],
              {
                cwd,
                env,
                timeoutMs: PUSH_TIMEOUT_MS,
              },
            );
            if (leased.code === 0) {
              await gitPrim.recordPublishedTip(cwd, branch, local, branch);
              return;
            }
            throw new Error(gitFailureMessage('push', leased, PUSH_TIMEOUT_MS));
          }
        }
        throw new Error(gitFailureMessage('push', result, PUSH_TIMEOUT_MS));
      }),
    credentials,
    {
      what: 'push',
      allowMachineFallback: false,
      ...(refreshCredentials !== undefined ? { refresh: refreshCredentials } : {}),
    },
  );
}

export async function runRemoteGit(
  args: readonly string[],
  opts: {
    cwd: string;
    what: string;
    credentials?: BoundGitCredentials | null | undefined;
    refreshCredentials?: (() => Promise<BoundGitCredentials>) | undefined;
    timeoutMs: number;
  },
) {
  let result = await runGit([...args], {
    cwd: opts.cwd,
    env: opts.credentials ? gitCredentialEnv(opts.credentials) : machineGitEnv(),
    timeoutMs: opts.timeoutMs,
  });
  if (
    result.code !== 0 &&
    opts.credentials !== undefined &&
    opts.credentials !== null &&
    opts.refreshCredentials !== undefined
  ) {
    const message = gitFailureMessage(opts.what, result, opts.timeoutMs);
    if (isGitAuthFailure(message)) {
      try {
        const fresh = await opts.refreshCredentials();
        result = await runGit([...args], {
          cwd: opts.cwd,
          env: gitCredentialEnv(fresh),
          timeoutMs: opts.timeoutMs,
        });
      } catch (err) {
        console.warn('[remote-git] credential refresh retry failed', {
          what: opts.what,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
  return result;
}

export async function changedFiles(cwd: string, baseBranch: string): Promise<string[]> {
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

export function boundedFiles(files: readonly string[]): { files: string[]; omittedFiles?: number } {
  if (files.length <= GIT_RECEIPT_MAX_FILES) return { files: [...files] };
  return {
    files: files.slice(0, GIT_RECEIPT_MAX_FILES),
    omittedFiles: files.length - GIT_RECEIPT_MAX_FILES,
  };
}

export function receiptOf(input: {
  branch: string;
  headSha: string | null;
  ahead: number;
  files: readonly string[];
  pushed: boolean;
  reason: GitReceipt['reason'];
  detail?: string | undefined;
  ship?: TaskShip | undefined;
}): GitReceipt {
  return gitReceiptSchema.parse({
    branch: input.branch,
    headSha: input.headSha,
    ahead: input.ahead,
    ...boundedFiles(input.files),
    pushed: input.pushed,
    reason: input.reason,
    ...(input.detail !== undefined ? { detail: input.detail.slice(0, 2000) } : {}),
    ...(input.ship !== undefined ? { ship: input.ship } : {}),
  });
}
