import { describe, expect, it } from 'vitest';
import {
  ACTIVE_LINKABLE_PHASES,
  ENDED_PHASES,
  isEndedPhase,
  isSettledTodoPhase,
  isTerminalTodoPhase,
  NON_RUNNING_COMPACTION_PHASES,
  PHASE_VALUES,
  TERMINAL_TODO_PHASES,
} from '../src/index.js';

describe('canonical Todo.phase groups (#6359)', () => {
  it('contains only valid PHASE_VALUES across every exported phase group', () => {
    const valid = new Set<string>(PHASE_VALUES);
    for (const group of [
      ENDED_PHASES,
      TERMINAL_TODO_PHASES,
      NON_RUNNING_COMPACTION_PHASES,
      ACTIVE_LINKABLE_PHASES,
    ]) {
      for (const phase of group) {
        expect(valid.has(phase)).toBe(true);
      }
    }
  });

  it('keeps ended, terminal, and settled predicates consistent with group membership', () => {
    for (const phase of PHASE_VALUES) {
      expect(isEndedPhase(phase)).toBe((ENDED_PHASES as readonly string[]).includes(phase));
      expect(isTerminalTodoPhase(phase)).toBe(
        (TERMINAL_TODO_PHASES as readonly string[]).includes(phase),
      );
      expect(isSettledTodoPhase(phase)).toBe(
        isTerminalTodoPhase(phase) || phase === 'waiting_merge',
      );
    }
    expect(isSettledTodoPhase('waiting_merge')).toBe(true);
    expect(isSettledTodoPhase('building')).toBe(false);
    expect(isTerminalTodoPhase('failed')).toBe(true);
    expect(isEndedPhase('failed')).toBe(false);
  });
});
