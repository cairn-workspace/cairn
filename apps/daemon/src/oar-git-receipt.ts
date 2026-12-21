import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BoundGitCredentials,
  type CommitIdentity,
  GIT_RECEIPT_MAX_FILES,
  type GitReceipt,
  gitReceiptSchema,
  localCommitIdentity,
  type OarWorkerShipSpec,
  type ProjectLandingMode,
  redactSecrets,
  type StreamAppendRequest,
  type StreamRecordInput,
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
  commitEnv,
  gitFailureMessage,
  gitPrim,
  isTaskOwnedBranch,
  landGitSquash,
  runGit,
  runGitOk,
  withGitNetRetries,
} from './git.js';
import { landLocalMerge } from './local-merge.js';
import { MachineApiError } from './machine-client.js';
import type { WorkspaceManager } from './workspace.js';

const META_TIMEOUT_MS = 30_000;
const PUSH_TIMEOUT_MS = 480_000;

function receiptSubject(input: {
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

function errorDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, ' ').trim().slice(0, 1000);
}

function missingRepository(message: string): boolean {
  return /does not exist|no such file or directory|not a git repository|repository .* not found/i.test(
    message,
  );
}

async function pushBranchNoForce(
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
          if (local !== null) await gitPrim.recordPublishedTip(cwd, branch, local);
          return;
        }
        const output = [result.stdout.trim(), result.stderr.trim()].filter(Boolean).join('\n');
        if (local !== null && isTaskOwnedBranch(branch) && isPushRejectedNoFastForward(output)) {
          const lease = await gitPrim.readPublishedTip(cwd, branch);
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
              await gitPrim.recordPublishedTip(cwd, branch, local);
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

async function runRemoteGit(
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
      } catch {}
    }
  }
  return result;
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

export interface ActiveWorkspaceShipContext {
  readonly spec: OarWorkerShipSpec;
  readonly beforeRefs: ReadonlyMap<string, string>;
  readonly startedAt: number;
}

const SHIP_OUTCOME_FILE = 'cairn-ship-outcome.json';
const SHIP_DETAIL_TAIL_CHARS = 1200;
const INTERRUPTED_SHIP_DETAIL = '合并指令被中断：它的进程已经退出，没有留下退出码。';
const NO_SHIP_OUTCOME_DETAIL =
  '没有找到合并指令的执行结果：指令没有被运行，或运行的脚本没有留下退出码。';

interface CustomShipOutcome {
  readonly exitCode: number | null;
  readonly at: number;
  readonly tail: string;
}

type CustomShipRecord =
  | { readonly kind: 'running'; readonly pid: number; readonly at: number }
  | { readonly kind: 'finished'; readonly outcome: CustomShipOutcome };

const SHIP_SETTLE_POLL_MS = 1_000;
const SHIP_SETTLE_TIMEOUT_MS = 30 * 60_000;

export interface SettleCustomShipOptions {
  readonly pollMs?: number;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly isAlive?: (pid: number) => boolean;
  readonly readRecord?: () => Promise<CustomShipRecord | null>;
}

async function readCustomShipRecord(
  cwd: string,
  startedAt: number,
): Promise<CustomShipRecord | null> {
  let record: { exitCode?: unknown; at?: unknown; tail?: unknown; state?: unknown; pid?: unknown };
  try {
    const gitDir = await runGitOk(['rev-parse', '--absolute-git-dir'], { cwd });
    record = JSON.parse(readFileSync(join(gitDir.trim(), SHIP_OUTCOME_FILE), 'utf8'));
  } catch {
    return null;
  }
  if (typeof record.at !== 'number' || record.at < startedAt) return null;
  if (record.state === 'running' && typeof record.pid === 'number') {
    return { kind: 'running', pid: record.pid, at: record.at };
  }
  if (typeof record.exitCode !== 'number') return null;
  const tail = String(
    redactSecrets(typeof record.tail === 'string' ? record.tail.trim() : '').value,
  ).slice(-SHIP_DETAIL_TAIL_CHARS);
  return { kind: 'finished', outcome: { exitCode: record.exitCode, at: record.at, tail } };
}

function isZombieProcess(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return false;
    return stat.slice(closeParen + 2, closeParen + 3) === 'Z';
  } catch {
    return false;
  }
}

export function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
  return !isZombieProcess(pid);
}

function waitForSettlePoll(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readCustomShipOutcome(
  cwd: string,
  startedAt: number,
): Promise<CustomShipOutcome | null> {
  const record = await readCustomShipRecord(cwd, startedAt);
  return record?.kind === 'finished' ? record.outcome : null;
}

export async function settleCustomShipOutcome(
  cwd: string,
  startedAt: number,
  options: SettleCustomShipOptions = {},
): Promise<CustomShipOutcome | null> {
  const pollMs = options.pollMs ?? SHIP_SETTLE_POLL_MS;
  const timeoutMs = options.timeoutMs ?? SHIP_SETTLE_TIMEOUT_MS;
  const signal = options.signal;
  const isAlive = options.isAlive ?? processAlive;
  const readRecord = options.readRecord ?? (() => readCustomShipRecord(cwd, startedAt));
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const record = await readRecord();
    if (record === null) return null;
    if (record.kind === 'finished') return record.outcome;
    if (!isAlive(record.pid) || signal?.aborted || Date.now() >= deadline) {
      const finalRecord = await readRecord();
      if (finalRecord?.kind === 'finished') return finalRecord.outcome;
      return { exitCode: null, at: record.at, tail: '' };
    }
    await waitForSettlePoll(Math.min(pollMs, Math.max(0, deadline - Date.now())), signal);
  }
}

function formatCustomShipDetail(outcome: CustomShipOutcome | null): string {
  if (outcome === null) return NO_SHIP_OUTCOME_DETAIL;
  if (outcome.exitCode === null) return INTERRUPTED_SHIP_DETAIL;
  const head =
    outcome.exitCode === 0
      ? '合并指令退出码 0，但远端目标分支没有变化'
      : `合并指令退出码 ${outcome.exitCode}`;
  return outcome.tail === '' ? head : `${head}：\n${outcome.tail}`;
}

export async function customShipDetail(cwd: string, startedAt: number): Promise<string> {
  return formatCustomShipDetail(await readCustomShipOutcome(cwd, startedAt));
}

export async function listRemoteHeadRefs(
  cwd: string,
  credentials?: BoundGitCredentials | null,
  refreshCredentials?: () => Promise<BoundGitCredentials>,
): Promise<Map<string, string>> {
  const result = await runRemoteGit(['ls-remote', '--heads', 'origin'], {
    cwd,
    what: 'ls-remote',
    credentials,
    refreshCredentials,
    timeoutMs: META_TIMEOUT_MS,
  });
  const map = new Map<string, string>();
  if (result.code !== 0) return map;
  for (const line of result.stdout.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?)\s+refs\/heads\/(.+)$/.exec(trimmed);
    if (match?.[1] && match[2]) {
      map.set(match[2], match[1]);
    }
  }
  return map;
}

export const LOCAL_OWNER_DIRTY_SHIP_REFUSAL =
  '本地仓库工作区存在未提交改动，已拒绝合并以保护当前工作区。';

export async function isWorktreeClean(dir: string): Promise<boolean> {
  const res = await runGit(['status', '--porcelain', '--untracked-files=all'], {
    cwd: dir,
    env: { GIT_OPTIONAL_LOCKS: '0' },
    timeoutMs: META_TIMEOUT_MS,
  });
  return res.code === 0 && res.stdout.trim() === '';
}

async function isAncestorInRepo(
  cwd: string,
  ancestor: string,
  descendant: string,
): Promise<boolean> {
  const res = await runGit(['merge-base', '--is-ancestor', ancestor, descendant], {
    cwd,
    timeoutMs: META_TIMEOUT_MS,
  });
  return res.code === 0;
}

const MAX_FALLBACK_FETCH_BRANCHES = 20;

function isNonShipStagingBranch(branchName: string, taskBranch: string): boolean {
  return (
    branchName === taskBranch ||
    branchName.startsWith('cairn/task-') ||
    branchName.startsWith('preflight/') ||
    branchName.startsWith('land/')
  );
}

async function hasLocalCommit(cwd: string, sha: string): Promise<boolean> {
  const res = await runGit(['cat-file', '-e', `${sha}^{commit}`], {
    cwd,
    timeoutMs: META_TIMEOUT_MS,
  });
  return res.code === 0;
}

async function fetchRemoteBranchTip(
  cwd: string,
  branchName: string,
  credentials?: BoundGitCredentials | null,
  refreshCredentials?: () => Promise<BoundGitCredentials>,
): Promise<string | null> {
  const fetched = await runRemoteGit(
    ['fetch', '--no-tags', '--quiet', '--end-of-options', 'origin', `refs/heads/${branchName}`],
    {
      cwd,
      what: 'fetch',
      credentials,
      refreshCredentials,
      timeoutMs: META_TIMEOUT_MS,
    },
  );
  if (fetched.code !== 0) return null;
  return gitPrim.resolveRef(cwd, 'FETCH_HEAD');
}

async function prefetchRemoteBranches(
  cwd: string,
  candidates: readonly { branchName: string; sha: string }[],
  credentials?: BoundGitCredentials | null,
  refreshCredentials?: () => Promise<BoundGitCredentials>,
): Promise<void> {
  const missingRefs: string[] = [];
  for (const candidate of candidates) {
    if (!(await hasLocalCommit(cwd, candidate.sha))) {
      missingRefs.push(`refs/heads/${candidate.branchName}`);
    }
  }
  if (missingRefs.length === 0) return;
  await runRemoteGit(
    ['fetch', '--no-tags', '--quiet', '--end-of-options', 'origin', ...missingRefs],
    {
      cwd,
      what: 'fetch',
      credentials,
      refreshCredentials,
      timeoutMs: META_TIMEOUT_MS,
    },
  );
}

async function resolveLandedTipForBranch(
  cwd: string,
  input: {
    branchName: string;
    headSha: string;
    beforeSha: string | undefined;
    afterSha: string | undefined;
    allowUnmovedExactMatch: boolean;
    credentials?: BoundGitCredentials | null | undefined;
    refreshCredentials?: (() => Promise<BoundGitCredentials>) | undefined;
  },
): Promise<string | null> {
  const { branchName, headSha, beforeSha, afterSha, allowUnmovedExactMatch } = input;
  if (afterSha === undefined) return null;
  if (afterSha === headSha) {
    return afterSha !== beforeSha || allowUnmovedExactMatch ? afterSha : null;
  }
  if (afterSha === beforeSha) return null;
  let candidateTip = afterSha;
  if (!(await hasLocalCommit(cwd, afterSha))) {
    const fetchedTip = await fetchRemoteBranchTip(
      cwd,
      branchName,
      input.credentials,
      input.refreshCredentials,
    );
    if (fetchedTip === null) return null;
    candidateTip = (await hasLocalCommit(cwd, afterSha)) ? afterSha : fetchedTip;
  }
  if (!(await isAncestorInRepo(cwd, headSha, candidateTip))) return null;
  if (beforeSha !== undefined && (await isAncestorInRepo(cwd, headSha, beforeSha))) {
    return null;
  }
  return candidateTip;
}

async function resolveRemoteShipLanding(input: {
  cwd: string;
  taskBranch: string;
  targetBranch: string;
  customInstruction: boolean;
  headSha: string | null;
  beforeRefs: ReadonlyMap<string, string>;
  afterRefs: ReadonlyMap<string, string>;
  customOutcome: CustomShipOutcome | null;
  credentials?: BoundGitCredentials | null | undefined;
  refreshCredentials?: (() => Promise<BoundGitCredentials>) | undefined;
}): Promise<{ branch: string; headSha: string } | null> {
  const {
    cwd,
    taskBranch,
    targetBranch,
    customInstruction,
    headSha,
    beforeRefs,
    afterRefs,
    customOutcome,
  } = input;
  if (headSha === null) return null;

  const targetTip = await resolveLandedTipForBranch(cwd, {
    branchName: targetBranch,
    headSha,
    beforeSha: beforeRefs.get(targetBranch),
    afterSha: afterRefs.get(targetBranch),
    allowUnmovedExactMatch: true,
    credentials: input.credentials,
    refreshCredentials: input.refreshCredentials,
  });
  if (targetTip !== null) {
    return { branch: targetBranch, headSha: targetTip };
  }

  if (!customInstruction) return null;
  if (customOutcome !== null && customOutcome.exitCode !== 0) return null;

  const movedCandidates: Array<{
    branchName: string;
    beforeSha: string | undefined;
    afterSha: string;
  }> = [];
  for (const [branchName, afterSha] of afterRefs.entries()) {
    if (branchName === targetBranch || isNonShipStagingBranch(branchName, taskBranch)) continue;
    const beforeSha = beforeRefs.get(branchName);
    if (afterSha === beforeSha) continue;
    if (afterSha === headSha) {
      return { branch: branchName, headSha: afterSha };
    }
    movedCandidates.push({ branchName, beforeSha, afterSha });
  }

  if (movedCandidates.length > 0) {
    const bounded = movedCandidates.slice(0, MAX_FALLBACK_FETCH_BRANCHES);
    await prefetchRemoteBranches(
      cwd,
      bounded.map((candidate) => ({ branchName: candidate.branchName, sha: candidate.afterSha })),
      input.credentials,
      input.refreshCredentials,
    );
    for (const candidate of bounded) {
      const landedTip = await resolveLandedTipForBranch(cwd, {
        branchName: candidate.branchName,
        headSha,
        beforeSha: candidate.beforeSha,
        afterSha: candidate.afterSha,
        allowUnmovedExactMatch: false,
        credentials: input.credentials,
        refreshCredentials: input.refreshCredentials,
      });
      if (landedTip !== null) {
        return { branch: candidate.branchName, headSha: landedTip };
      }
    }
  }

  const beforeBase = beforeRefs.get(targetBranch);
  const headAlreadyOnBeforeBase =
    beforeBase !== undefined &&
    (headSha === beforeBase || (await isAncestorInRepo(cwd, headSha, beforeBase)));
  if (!headAlreadyOnBeforeBase) {
    for (const [branchName, afterSha] of afterRefs.entries()) {
      if (branchName === targetBranch || isNonShipStagingBranch(branchName, taskBranch)) continue;
      if (afterSha === headSha) {
        return { branch: branchName, headSha: afterSha };
      }
    }
  }

  return null;
}

async function buildLocalMergeCommitIfNeeded(input: {
  localPath: string;
  baseSha: string;
  headSha: string;
  message: string;
  identity: CommitIdentity;
}): Promise<{ commit: string } | { reason: string }> {
  if (input.baseSha === input.headSha) return { commit: input.baseSha };
  if (await isAncestorInRepo(input.localPath, input.baseSha, input.headSha)) {
    return { commit: input.headSha };
  }
  if (await isAncestorInRepo(input.localPath, input.headSha, input.baseSha)) {
    return { commit: input.baseSha };
  }
  const temp = mkdtempSync(join(tmpdir(), 'cairn-local-ship-'));
  const candidate = join(temp, 'candidate');
  let added = false;
  try {
    await runGitOk(['worktree', 'add', '--detach', candidate, input.baseSha], {
      cwd: input.localPath,
    });
    added = true;
    const merged = await runGit(['merge', '--no-ff', '--no-commit', input.headSha], {
      cwd: candidate,
      env: commitEnv(input.identity),
    });
    if (merged.code !== 0) {
      const unmerged = await runGit(['diff', '--name-only', '--diff-filter=U'], {
        cwd: candidate,
      });
      const files = unmerged.stdout
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l !== '');
      return {
        reason: files.length > 0 ? `合并冲突：${files.join('、')}` : '本地分支合并存在冲突',
      };
    }
    const tree = await runGitOk(['write-tree'], { cwd: candidate });
    const commit = await runGitOk(
      ['commit-tree', tree, '-p', input.baseSha, '-p', input.headSha, '-m', input.message],
      { cwd: input.localPath, env: commitEnv(input.identity) },
    );
    return { commit };
  } finally {
    if (added) await gitPrim.worktreeRemoveForce(input.localPath, candidate);
    rmSync(temp, { recursive: true, force: true });
  }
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
  taskTitle?: string | undefined;
  commitIdentity: CommitIdentity | undefined;
  workspaces: WorkspaceManager;
  ship?: ActiveWorkspaceShipContext | undefined;
  credentials?: BoundGitCredentials | null | undefined;
  refreshCredentials?: (() => Promise<BoundGitCredentials>) | undefined;
}): Promise<GitReceipt> {
  const identity = input.commitIdentity ?? localCommitIdentity('Cairn');
  if (
    input.ship !== undefined &&
    input.localPath !== undefined &&
    !input.ship.spec.customInstruction &&
    !(await isWorktreeClean(input.localPath))
  ) {
    // Dirty local owner checkout: refuse and leave owner tree and refs byte-identical.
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

  // Keep `refs/heads/${input.branch}` aligned with the worktree's `HEAD` (which `headSha`, `ahead`,
  // and `changedFiles` all inspect) so both `pushBranchNoForce` and `landLocalMerge` operate on the
  // exact commit judged above even if the worker committed on a custom sub-branch inside its worktree.
  if (headSha !== null) {
    await runGit(['update-ref', `refs/heads/${input.branch}`, headSha], {
      cwd: input.cwd,
      timeoutMs: META_TIMEOUT_MS,
    });
  }

  if (input.ship !== undefined) {
    const targetBranch = input.ship.spec.targetBranch;
    const at = Date.now();
    // 1. Local project default ship: atomically land into clean owner checkout.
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
      const stagingRef = `refs/cairn/ship-objects/${input.ship.spec.shipId}`;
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
          receipt: `refs/cairn/local-merges/${input.ship.spec.shipId}`,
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

    // 2. Remote / GitHub or custom shipInstruction: inspect actual remote branch movement.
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

    // Target branch was not updated on origin (e.g. protected branch rejected push): ensure task
    // branch is pushed without force when possible and report failed ship state with reason.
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
        target: taskPushed ? input.branch : targetBranch,
        ...(finalHeadSha !== null ? { headSha: finalHeadSha } : {}),
        reason: failReason,
        ...(detail !== undefined ? { detail } : {}),
        at,
      },
    });
  }

  // Commits that already exist are pushed even when the auto-commit of leftovers failed: the
  // outcome of the push is decided here and never revisited by receipt validation.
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
  taskTitle?: string | undefined;
  commitIdentity: CommitIdentity | undefined;
  workspaces: WorkspaceManager;
  ship?: ActiveWorkspaceShipContext | undefined;
  credentials?: BoundGitCredentials | null | undefined;
  refreshCredentials?: (() => Promise<BoundGitCredentials>) | undefined;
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
