import { type OrthogonalTaskState, orthogonalStateFromPhase, type Phase } from './phase.js';
import type { OarSessionStatus, TaskShipState } from './stream.js';

export function orthogonalStateFromSessionStatus(status: OarSessionStatus): OrthogonalTaskState {
  switch (status) {
    case 'opening':
    case 'active':
    case 'stopping':
      return { execution: 'running', blockedBy: 'none', archived: false };
    case 'warm_idle':
      return { execution: 'idle', blockedBy: 'none', archived: false };
    case 'waiting_approval':
      return { execution: 'paused', blockedBy: 'approval', archived: false };
    case 'waiting_question':
      return { execution: 'paused', blockedBy: 'question', archived: false };
    case 'needs_attention':
      return { execution: 'paused', blockedBy: 'attention', archived: false };
    case 'rate_limited':
      return { execution: 'paused', blockedBy: 'rate_limit', archived: false };
    case 'parked_offline':
      return { execution: 'paused', blockedBy: 'offline', archived: false };
    case 'completed':
      return { execution: 'done', blockedBy: 'none', archived: false };
    case 'failed':
      return { execution: 'failed', blockedBy: 'none', archived: false };
    case 'interrupted':
    case 'disposed':
      return { execution: 'stopped', blockedBy: 'none', archived: false };
  }
}

export function deriveOrthogonalTaskState(input: {
  readonly phase: Phase;
  readonly sessionStatus?: OarSessionStatus | null;
  readonly shipState?: TaskShipState | null;
}): OrthogonalTaskState {
  const base = orthogonalStateFromPhase(input.phase);
  if (
    base.archived ||
    base.execution === 'done' ||
    base.execution === 'failed' ||
    base.execution === 'stopped'
  ) {
    return base;
  }
  if (input.phase === 'waiting_merge' && input.shipState === 'shipping') {
    return { execution: 'running', blockedBy: 'none', archived: false };
  }
  if (base.execution === 'paused') {
    return base;
  }
  if (input.sessionStatus != null) {
    const sess = orthogonalStateFromSessionStatus(input.sessionStatus);
    if (sess.execution === 'paused') {
      return sess;
    }
  }
  return base;
}
