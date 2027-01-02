import type { GithubPullPanel } from '../../lib/github.js';
import { mergeStateOf } from '../../runtime/tasks/thread-pr.js';

export interface PrUnmergeablePayload {
  readonly kind: 'pr_unmergeable';
  readonly reason: string;
  readonly headSha?: string | undefined;
}

export function unmergeableReasonOf(input: {
  readonly prLabel: string;
  readonly pull: GithubPullPanel;
  readonly leftMergeQueue: boolean;
}): string | null {
  const { prLabel, pull, leftMergeQueue } = input;
  if (pull.merged || pull.state !== 'open') return null;
  const hasConflict = mergeStateOf(pull.mergeableState) === 'dirty' || pull.mergeable === false;
  const baseBranch = pull.baseRef ?? 'main';
  if (hasConflict && leftMergeQueue) {
    return `PR ${prLabel} left the merge queue and has merge conflicts with ${baseBranch}. Rebase or resolve conflicts before re-queuing.`;
  }
  if (hasConflict) {
    return `PR ${prLabel} has merge conflicts with ${baseBranch} and cannot be merged. Rebase or resolve conflicts before landing.`;
  }
  if (leftMergeQueue && pull.draft) {
    return `PR ${prLabel} left the merge queue and is now a draft. Mark it ready for review and re-enable auto-merge.`;
  }
  if (leftMergeQueue) {
    return `PR ${prLabel} left the merge queue (auto-merge is now off) and can no longer merge automatically.`;
  }
  return null;
}

export function serializePrUnmergeablePayload(reason: string, headSha: string | null): string {
  const payload: PrUnmergeablePayload = {
    kind: 'pr_unmergeable',
    reason,
    ...(headSha !== null && headSha !== '' ? { headSha } : {}),
  };
  return JSON.stringify(payload);
}

export function parsePrUnmergeablePayload(raw: string | null): PrUnmergeablePayload | null {
  if (raw === null || raw === '') return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (
      parsed.kind !== 'pr_unmergeable' ||
      typeof parsed.reason !== 'string' ||
      parsed.reason === ''
    ) {
      return null;
    }
    return {
      kind: 'pr_unmergeable',
      reason: parsed.reason,
      ...(typeof parsed.headSha === 'string' && parsed.headSha !== ''
        ? { headSha: parsed.headSha }
        : {}),
    };
  } catch {
    return null;
  }
}
