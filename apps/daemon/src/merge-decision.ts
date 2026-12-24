import { CLIENT_ERROR_CODES } from '@cairn/shared';
export interface LocalMergeFacts {
  defaultBranch: string;
  currentBranch: string | null;
  worktreeClean: boolean;
}

export type LocalMergeDecision =
  | { action: 'fast-forward' }
  | { action: 'update-ref' }
  | {
      action: 'hold';
      reason: 'worktree-dirty';
    };

export function decideLocalMerge(facts: LocalMergeFacts): LocalMergeDecision {
  if (!facts.worktreeClean) return { action: 'hold', reason: CLIENT_ERROR_CODES.worktreeDirty };
  if (facts.currentBranch === facts.defaultBranch) return { action: 'fast-forward' };
  return { action: 'update-ref' };
}
