import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type BoundGitCredentials,
  type CommitIdentity,
  TASK_BRANCH_PREFIX,
  taskBranchPrefixOf,
} from '@cairn/shared';
import { commitEnv, gitPrim, runGit, runGitOk } from '../git/index.js';
import type { CustomShipOutcome } from './custom-ship.js';

import { META_TIMEOUT_MS, runRemoteGit } from './remote-git.js';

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
  return gitPrim.isAncestor(cwd, ancestor, descendant);
}

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

async function treeMergedEquivalently(
  cwd: string,
  baseSha: string,
  headSha: string,
): Promise<boolean> {
  const merged = await runGit(['merge-tree', '--write-tree', '--no-messages', baseSha, headSha], {
    cwd,
    timeoutMs: META_TIMEOUT_MS,
  });
  if (merged.code !== 0) return false;
  const mergedTree = merged.stdout.split('\n')[0]?.trim() ?? '';
  if (!SHA_RE.test(mergedTree)) return false;
  const baseTree = await runGit(['rev-parse', '--verify', `${baseSha}^{tree}`], {
    cwd,
    timeoutMs: META_TIMEOUT_MS,
  });
  return baseTree.code === 0 && baseTree.stdout.trim() === mergedTree;
}

async function hasNonEmptyChangeFromBase(
  cwd: string,
  baseSha: string,
  headSha: string,
): Promise<boolean> {
  const mb = await runGit(['merge-base', baseSha, headSha], {
    cwd,
    timeoutMs: META_TIMEOUT_MS,
  });
  const mergeBase = mb.stdout.trim();
  if (mb.code !== 0 || !SHA_RE.test(mergeBase)) return false;
  const diff = await runGit(['diff', '--quiet', mergeBase, headSha], {
    cwd,
    timeoutMs: META_TIMEOUT_MS,
  });
  return diff.code === 1;
}

const MAX_FALLBACK_FETCH_BRANCHES = 20;

function isNonShipStagingBranch(branchName: string, taskBranch: string): boolean {
  const taskPrefix = taskBranchPrefixOf(taskBranch);
  return (
    branchName === taskBranch ||
    branchName.startsWith(TASK_BRANCH_PREFIX) ||
    (taskPrefix !== null && branchName.startsWith(taskPrefix)) ||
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
  if (!(await isAncestorInRepo(cwd, headSha, candidateTip))) {
    if (beforeSha !== undefined && (await hasLocalCommit(cwd, beforeSha))) {
      if (await treeMergedEquivalently(cwd, beforeSha, headSha)) return null;
    }
    if (
      (await hasNonEmptyChangeFromBase(cwd, candidateTip, headSha)) &&
      (await treeMergedEquivalently(cwd, candidateTip, headSha))
    ) {
      return candidateTip;
    }
    return null;
  }
  if (beforeSha !== undefined && (await isAncestorInRepo(cwd, headSha, beforeSha))) {
    return null;
  }
  return candidateTip;
}

export async function resolveRemoteShipLanding(input: {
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

export async function buildLocalMergeCommitIfNeeded(input: {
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
    await gitPrim.worktreeAddDetached(input.localPath, candidate, input.baseSha);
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

export async function isProtectedBranch(localPath: string, branch: string): Promise<boolean> {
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
