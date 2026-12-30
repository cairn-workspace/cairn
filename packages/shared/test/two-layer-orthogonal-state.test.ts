import { describe, expect, test } from 'vitest';
import * as shared from '../src/index.js';

describe('2-layer orthogonal state machine (#8468)', () => {
  test('prunes zombie planning/confirm phases and retires WORK_STATE_VALUES', () => {
    expect(shared.PHASE_VALUES).not.toContain('planning');
    expect(shared.PHASE_VALUES).not.toContain('confirm');
    expect('WORK_STATE_VALUES' in shared).toBe(false);
    expect('workStateOfPhase' in shared).toBe(false);
    expect('workStateSchema' in shared).toBe(false);
  });

  test('exposes canonical Layer 1 lifecycle(5) x waitReason(3) and maps all phases', () => {
    expect(shared.TODO_LIFECYCLE_VALUES).toEqual([
      'pending',
      'running',
      'done',
      'failed',
      'stopped',
    ]);
    expect(shared.TODO_WAIT_REASON_VALUES).toEqual(['none', 'owner', 'system']);

    expect(shared.businessStateFromPhase('todo')).toEqual({
      lifecycle: 'pending',
      waitReason: 'none',
      archived: false,
    });
    expect(shared.businessStateFromPhase('queued')).toEqual({
      lifecycle: 'running',
      waitReason: 'system',
      archived: false,
    });
    expect(shared.businessStateFromPhase('building')).toEqual({
      lifecycle: 'running',
      waitReason: 'none',
      archived: false,
    });
    expect(shared.businessStateFromPhase('needs_input')).toEqual({
      lifecycle: 'running',
      waitReason: 'owner',
      archived: false,
    });
    expect(shared.businessStateFromPhase('waiting_merge')).toEqual({
      lifecycle: 'running',
      waitReason: 'owner',
      archived: false,
    });
    expect(shared.businessStateFromPhase('done')).toEqual({
      lifecycle: 'done',
      waitReason: 'none',
      archived: false,
    });
    expect(shared.businessStateFromPhase('failed')).toEqual({
      lifecycle: 'failed',
      waitReason: 'none',
      archived: false,
    });
    expect(shared.businessStateFromPhase('stopped')).toEqual({
      lifecycle: 'stopped',
      waitReason: 'none',
      archived: false,
    });
    expect(shared.businessStateFromPhase('closed')).toEqual({
      lifecycle: 'stopped',
      waitReason: 'none',
      archived: true,
    });
    expect(shared.businessStateFromPhase('done', { archivedAt: 123 })).toEqual({
      lifecycle: 'done',
      waitReason: 'none',
      archived: true,
    });
  });

  test('exposes canonical Layer 2 session processState(3) and owner-waiting guard', () => {
    expect(shared.SESSION_PROCESS_STATE_VALUES).toEqual(['cold', 'running', 'warm']);
    expect(shared.processStateFromSessionStatus('opening')).toBe('running');
    expect(shared.processStateFromSessionStatus('active')).toBe('running');
    expect(shared.processStateFromSessionStatus('stopping')).toBe('running');
    expect(shared.processStateFromSessionStatus('warm_idle')).toBe('warm');
    expect(shared.processStateFromSessionStatus('waiting_approval')).toBe('warm');
    expect(shared.processStateFromSessionStatus('waiting_question')).toBe('warm');
    expect(shared.processStateFromSessionStatus('needs_attention')).toBe('warm');
    expect(shared.processStateFromSessionStatus('disposed')).toBe('cold');
    expect(shared.processStateFromSessionStatus('completed')).toBe('cold');
    expect(shared.processStateFromSessionStatus('failed')).toBe('cold');
    expect(shared.processStateFromSessionStatus('interrupted')).toBe('cold');
    expect(shared.processStateFromSessionStatus('rate_limited')).toBe('cold');
    expect(shared.processStateFromSessionStatus('parked_offline')).toBe('cold');

    expect(shared.isOwnerWaitingSessionStatus('waiting_question')).toBe(true);
    expect(shared.isOwnerWaitingSessionStatus('waiting_approval')).toBe(true);
    expect(shared.isOwnerWaitingSessionStatus('needs_attention')).toBe(true);
    expect(shared.isOwnerWaitingSessionStatus('warm_idle')).toBe(false);
    expect(shared.isOwnerWaitingSessionStatus('active')).toBe(false);
  });
});
