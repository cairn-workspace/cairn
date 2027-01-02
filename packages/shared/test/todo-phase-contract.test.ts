import { describe, expect, it } from 'vitest';
import {
  deriveOrthogonalTaskState,
  orthogonalStateFromSessionStatus,
} from '../src/protocol/orthogonal-state.js';
import {
  BOARD_DROP_PHASES,
  boardColumnFor,
  boardColumnFromOrthogonal,
  canBoardDrop,
  canOrchestrate,
  contractSectionFromOrthogonal,
  isEndedPhase,
  isWaitingPhase,
  ORCHESTRATE_PHASES,
  orthogonalStateFromPhase,
  PHASE_VALUES,
  TODO_PHASE_CONTRACT,
  todoAllowsAction,
  todoLeftControl,
  todoPhaseContract,
} from '../src/protocol/phase.js';
import { OAR_SESSION_STATUS_VALUES } from '../src/protocol/stream.js';
import {
  classifySidebarTodo,
  isCompletedSidebarTodo,
  planSidebarTaskTree,
} from '../src/ui-tokens/sidebar-task-tree.js';

describe('TODO_PHASE_CONTRACT state-matrix invariants (s230)', () => {
  it('covers every TodoPhase in PHASE_VALUES with valid contract entries', () => {
    expect(Object.keys(TODO_PHASE_CONTRACT).sort()).toEqual([...PHASE_VALUES].sort());

    for (const phase of PHASE_VALUES) {
      const contract = todoPhaseContract(phase);
      expect(contract.allowedActions).toContain(contract.primaryAction);
      expect(contract.allowedActions).toContain('open');
      expect(todoLeftControl(phase)).toBe(contract.leftControl);
    }
  });

  it('invariant (i): any phase lacking complete MUST NOT have leftControl === checkbox', () => {
    for (const phase of PHASE_VALUES) {
      const contract = todoPhaseContract(phase);
      const allowsComplete = todoAllowsAction(phase, 'complete');
      if (!allowsComplete) {
        expect(contract.leftControl).not.toBe('checkbox');
        expect(contract.leftControl).toBe('status-icon');
      } else {
        expect(contract.leftControl).toBe('checkbox');
      }
    }
  });

  it('invariant (ii): failed and stopped expose direct archive + retry and never map to needs_input', () => {
    for (const phase of ['failed', 'stopped'] as const) {
      const contract = todoPhaseContract(phase);
      expect(contract.section).not.toBe('needs_input');
      expect(contract.leftControl).toBe('status-icon');
      expect(contract.allowedActions).toContain('archive');
      expect(contract.allowedActions).toContain('retry');
      expect(contract.allowedActions).not.toContain('complete');
      expect(contract.primaryAction).toBe('retry');
    }
    expect(canOrchestrate('failed')).toBe(true);
    expect(todoPhaseContract('failed').section).toBe('failed');
    expect(todoPhaseContract('stopped').section).toBe('stopped');
    expect(todoPhaseContract('done').section).toBe('resolved');
    expect(contractSectionFromOrthogonal(orthogonalStateFromPhase('stopped'))).toBe('stopped');
    expect(isCompletedSidebarTodo({ phase: 'stopped', section: 'stopped' })).toBe(true);
    expect(classifySidebarTodo({ phase: 'stopped', section: 'stopped' })).toBe('completed');
    expect(planSidebarTaskTree([{ phase: 'stopped', section: 'stopped' }]).primary).toEqual([]);
    expect(todoAllowsAction('unknown_phase', 'complete')).toBe(false);
    expect(todoAllowsAction('unknown_phase', 'archive')).toBe(false);
    expect(todoLeftControl('unknown_phase')).toBe('status-icon');
  });

  it('every phase that is over is completed for the owner, and no other phase is', () => {
    for (const phase of PHASE_VALUES) {
      for (const section of [TODO_PHASE_CONTRACT[phase].section, null]) {
        const over = isEndedPhase(phase);
        expect(isCompletedSidebarTodo({ phase, section }), `${phase}/${section}`).toBe(over);
      }
    }
  });

  it('waiting_merge belongs to needs_input, stays non-ended, and allows manual complete', () => {
    expect(PHASE_VALUES).toContain('waiting_merge');
    const contract = todoPhaseContract('waiting_merge' as (typeof PHASE_VALUES)[number]);
    expect(contract.section).toBe('needs_input');
    expect(contract.leftControl).toBe('checkbox');
    expect(contract.allowedActions).toEqual(['complete', 'archive', 'open']);
    expect(isWaitingPhase('waiting_merge')).toBe(true);
    expect(isEndedPhase('waiting_merge')).toBe(false);
  });
});

describe('manual moves fold phases into four columns (#351, #753)', () => {
  it('column mapping is the #351 single-key fold (no hasChanges param)', () => {
    expect(boardColumnFor).toHaveLength(1);
    expect(boardColumnFor('todo')).toBe('todo');
    expect(boardColumnFor('queued')).toBe('running');
    expect(boardColumnFor('building')).toBe('running');
    expect(boardColumnFor('failed')).toBe('needs_attention');
    expect(boardColumnFor('done')).toBe('done');
    expect(boardColumnFor('closed')).toBe('done');
  });

  it('manual drop targets are the writable columns (#753)', () => {
    expect(BOARD_DROP_PHASES).toEqual(['todo', 'building', 'done']);
  });

  it('canBoardDrop → building only for phases orchestrate accepts (#1457)', () => {
    expect(ORCHESTRATE_PHASES).toEqual(['todo', 'failed']);
    for (const phase of PHASE_VALUES) {
      if (canBoardDrop(phase, 'building')) expect(canOrchestrate(phase), phase).toBe(true);
    }
  });

  it('canBoardDrop is the per-source manual matrix (#753)', () => {
    expect(canBoardDrop('todo', 'building')).toBe(true);
    expect(canBoardDrop('todo', 'done')).toBe(true);
    expect(canBoardDrop('failed', 'todo')).toBe(true);
    expect(canBoardDrop('failed', 'done')).toBe(true);
    expect(canBoardDrop('done', 'todo')).toBe(true);
    expect(canBoardDrop('done', 'building')).toBe(false);
    expect(canBoardDrop('queued', 'todo')).toBe(true);
    expect(canBoardDrop('queued', 'done')).toBe(true);
    expect(canBoardDrop('queued', 'building')).toBe(false);
    expect(canBoardDrop('building', 'todo')).toBe(true);
    expect(canBoardDrop('building', 'done')).toBe(true);
    expect(canBoardDrop('todo', 'todo')).toBe(false);
    expect(canBoardDrop('closed', 'todo')).toBe(true);
    expect(canBoardDrop('done', 'failed')).toBe(false);
  });
});

describe('orthogonal task state projection (#8327)', () => {
  it('projects every Phase and preserves boardColumnFor / TODO_PHASE_CONTRACT parity', () => {
    for (const phase of PHASE_VALUES) {
      const state = orthogonalStateFromPhase(phase);
      if (state.blockedBy !== 'none') {
        expect(state.execution).toBe('paused');
      }
      if (state.archived) {
        expect(state.execution).toBe('stopped');
        expect(state.blockedBy).toBe('none');
      }
      expect(boardColumnFromOrthogonal(state)).toBe(boardColumnFor(phase));
      expect(contractSectionFromOrthogonal(state)).toBe(TODO_PHASE_CONTRACT[phase].section);
    }
  });

  it('projects every OarSessionStatus with blockedBy => paused invariant', () => {
    for (const status of OAR_SESSION_STATUS_VALUES) {
      const state = orthogonalStateFromSessionStatus(status);
      expect(state.archived).toBe(false);
      if (state.blockedBy !== 'none') {
        expect(state.execution).toBe('paused');
      }
    }
  });

  it('derives combined orthogonal state across phase, sessionStatus, and shipState', () => {
    expect(
      deriveOrthogonalTaskState({ phase: 'building', sessionStatus: 'waiting_approval' }),
    ).toEqual({ execution: 'paused', blockedBy: 'approval', archived: false });

    expect(
      deriveOrthogonalTaskState({ phase: 'building', sessionStatus: 'parked_offline' }),
    ).toEqual({ execution: 'paused', blockedBy: 'offline', archived: false });

    expect(deriveOrthogonalTaskState({ phase: 'waiting_merge', shipState: 'shipping' })).toEqual({
      execution: 'running',
      blockedBy: 'none',
      archived: false,
    });

    expect(deriveOrthogonalTaskState({ phase: 'done', sessionStatus: 'waiting_approval' })).toEqual(
      { execution: 'done', blockedBy: 'none', archived: false },
    );

    expect(
      deriveOrthogonalTaskState({ phase: 'closed', sessionStatus: 'waiting_question' }),
    ).toEqual({ execution: 'stopped', blockedBy: 'none', archived: true });
  });
});
