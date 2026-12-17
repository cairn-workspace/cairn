import { describe, expect, it } from 'vitest';
import {
  canOrchestrate,
  isEndedPhase,
  isWaitingPhase,
  PHASE_VALUES,
  TODO_PHASE_CONTRACT,
  todoAllowsAction,
  todoLeftControl,
  todoPhaseContract,
} from '../src/phase.js';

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
