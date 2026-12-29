import { describe, expect, it } from 'vitest';
import {
  BOARD_DROP_PHASES,
  boardColumnFor,
  canBoardDrop,
  canOrchestrate,
  isEndedPhase,
  isWaitingPhase,
  ORCHESTRATE_PHASES,
  PHASE_VALUES,
  TODO_PHASE_CONTRACT,
  todoAllowsAction,
  todoLeftControl,
  todoPhaseContract,
} from '../src/protocol/phase.js';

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
    expect(todoAllowsAction('unknown_phase', 'complete')).toBe(false);
    expect(todoAllowsAction('unknown_phase', 'archive')).toBe(false);
    expect(todoLeftControl('unknown_phase')).toBe('status-icon');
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
    expect(boardColumnFor('planning')).toBe('running');
    expect(boardColumnFor('building')).toBe('running');
    expect(boardColumnFor('confirm')).toBe('needs_attention');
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
    expect(canBoardDrop('confirm', 'todo')).toBe(true);
    expect(canBoardDrop('confirm', 'done')).toBe(true);
    expect(canBoardDrop('confirm', 'building')).toBe(false);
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
    expect(canBoardDrop('planning', 'building')).toBe(false);
    expect(canBoardDrop('closed', 'todo')).toBe(true);
    expect(canBoardDrop('done', 'failed')).toBe(false);
    expect(canBoardDrop('done', 'confirm')).toBe(false);
  });
});
