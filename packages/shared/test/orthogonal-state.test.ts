import { describe, expect, it } from 'vitest';
import {
  deriveOrthogonalTaskState,
  orthogonalStateFromSessionStatus,
} from '../src/protocol/orthogonal-state.js';
import {
  type OrthogonalTaskState,
  orthogonalStateFromPhase,
  PHASE_VALUES,
} from '../src/protocol/phase.js';
import {
  OAR_SESSION_STATUS_VALUES,
  type OarSessionStatus,
  TASK_SHIP_STATES,
} from '../src/protocol/stream.js';

const EXPECTED_SESSION_STATE: Readonly<Record<OarSessionStatus, OrthogonalTaskState>> = {
  opening: { execution: 'running', blockedBy: 'none', archived: false },
  active: { execution: 'running', blockedBy: 'none', archived: false },
  stopping: { execution: 'running', blockedBy: 'none', archived: false },
  warm_idle: { execution: 'idle', blockedBy: 'none', archived: false },
  waiting_approval: { execution: 'paused', blockedBy: 'approval', archived: false },
  waiting_question: { execution: 'paused', blockedBy: 'question', archived: false },
  needs_attention: { execution: 'paused', blockedBy: 'attention', archived: false },
  rate_limited: { execution: 'paused', blockedBy: 'rate_limit', archived: false },
  parked_offline: { execution: 'paused', blockedBy: 'offline', archived: false },
  completed: { execution: 'done', blockedBy: 'none', archived: false },
  failed: { execution: 'failed', blockedBy: 'none', archived: false },
  interrupted: { execution: 'stopped', blockedBy: 'none', archived: false },
  disposed: { execution: 'stopped', blockedBy: 'none', archived: false },
};

describe('orthogonalStateFromSessionStatus (#8327)', () => {
  it('maps every OarSessionStatus to the exact orthogonal state with archived=false', () => {
    expect(Object.keys(EXPECTED_SESSION_STATE).sort()).toEqual(
      [...OAR_SESSION_STATUS_VALUES].sort(),
    );
    for (const status of OAR_SESSION_STATUS_VALUES) {
      const state = orthogonalStateFromSessionStatus(status);
      expect(state, status).toEqual(EXPECTED_SESSION_STATE[status]);
      expect(state.archived, status).toBe(false);
      if (state.blockedBy !== 'none') {
        expect(state.execution, status).toBe('paused');
      }
    }
  });
});

describe('deriveOrthogonalTaskState (#8327)', () => {
  it('preserves terminal and archived phases regardless of sessionStatus or shipState', () => {
    for (const phase of ['done', 'failed', 'stopped', 'closed'] as const) {
      const base = orthogonalStateFromPhase(phase);
      for (const sessionStatus of [null, undefined, ...OAR_SESSION_STATUS_VALUES]) {
        for (const shipState of [null, undefined, ...TASK_SHIP_STATES]) {
          expect(deriveOrthogonalTaskState({ phase, sessionStatus, shipState })).toEqual(base);
        }
      }
    }
  });

  it('maps waiting_merge to running only when shipState is shipping', () => {
    expect(deriveOrthogonalTaskState({ phase: 'waiting_merge', shipState: 'shipping' })).toEqual({
      execution: 'running',
      blockedBy: 'none',
      archived: false,
    });
    for (const shipState of [null, undefined, 'shipped', 'failed'] as const) {
      expect(
        deriveOrthogonalTaskState({
          phase: 'waiting_merge',
          shipState,
          sessionStatus: 'waiting_approval',
        }),
      ).toEqual({
        execution: 'paused',
        blockedBy: 'merge',
        archived: false,
      });
    }
  });

  it('preserves phase-level paused blockers even if sessionStatus reports another pause or run', () => {
    for (const phase of ['confirm', 'needs_input', 'waiting_merge'] as const) {
      const base = orthogonalStateFromPhase(phase);
      expect(base.execution).toBe('paused');
      for (const sessionStatus of OAR_SESSION_STATUS_VALUES) {
        expect(deriveOrthogonalTaskState({ phase, sessionStatus })).toEqual(base);
      }
    }
  });

  it('lets paused sessionStatus override active/queued/idle phases, leaving non-paused unchanged', () => {
    for (const phase of ['todo', 'queued', 'planning', 'building'] as const) {
      const base = orthogonalStateFromPhase(phase);
      expect(deriveOrthogonalTaskState({ phase, sessionStatus: null })).toEqual(base);
      expect(deriveOrthogonalTaskState({ phase, sessionStatus: undefined })).toEqual(base);
      for (const sessionStatus of OAR_SESSION_STATUS_VALUES) {
        const sess = orthogonalStateFromSessionStatus(sessionStatus);
        const derived = deriveOrthogonalTaskState({ phase, sessionStatus });
        if (sess.execution === 'paused') {
          expect(derived, `${phase}+${sessionStatus}`).toEqual(sess);
        } else {
          expect(derived, `${phase}+${sessionStatus}`).toEqual(base);
        }
      }
    }
  });

  it('maintains orthogonal invariants across the full cross-product of inputs', () => {
    for (const phase of PHASE_VALUES) {
      for (const sessionStatus of [null, ...OAR_SESSION_STATUS_VALUES]) {
        for (const shipState of [null, ...TASK_SHIP_STATES]) {
          const state = deriveOrthogonalTaskState({ phase, sessionStatus, shipState });
          if (state.blockedBy !== 'none') {
            expect(state.execution, `${phase}/${sessionStatus}/${shipState}`).toBe('paused');
          }
          if (state.archived) {
            expect(state.execution, `${phase}/${sessionStatus}/${shipState}`).toBe('stopped');
            expect(state.blockedBy, `${phase}/${sessionStatus}/${shipState}`).toBe('none');
          }
        }
      }
    }
  });
});
