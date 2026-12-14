import { describe, expect, test } from 'vitest';
import {
  phaseFromPoll,
  resolveConfirmConflict,
} from '../src/routes/machine-authorize-page.js';

describe('MachineAuthorizePage enrollment state transitions (#5449)', () => {
  test('poll response with status rejected transitions cleanly to rejected phase', () => {
    expect(phaseFromPoll({ status: 'rejected' })).toEqual({ phase: 'rejected' });
  });

  test('poll response covers pending, authorized, and expired states', () => {
    expect(phaseFromPoll({ status: 'pending', name: 'studio-mac', code: 'ABCD-2345' })).toEqual({
      phase: 'pending',
      polled: true,
      name: 'studio-mac',
      code: 'ABCD-2345',
    });
    expect(phaseFromPoll({ status: 'authorized', name: 'studio-mac' })).toEqual({
      phase: 'authorized',
      name: 'studio-mac',
    });
    expect(phaseFromPoll({ status: 'expired' })).toEqual({ phase: 'expired' });
  });

  test('409 on confirm queries poll truth and reports rejected instead of false authorized', async () => {
    const result = await resolveConfirmConflict(
      'enroll-1',
      new Error('enrollment was rejected'),
      async () => ({ status: 'rejected' }),
    );
    expect(result).toEqual({ phase: 'rejected' });
  });

  test('409 on confirm reports authorized when poll confirms authorized', async () => {
    const result = await resolveConfirmConflict(
      'enroll-2',
      new Error('enrollment already authorized'),
      async () => ({ status: 'authorized', name: 'studio-mac' }),
    );
    expect(result).toEqual({ phase: 'authorized', name: 'studio-mac' });
  });

  test('409 on confirm falls back to rejected when follow-up poll fails with rejected error', async () => {
    const result = await resolveConfirmConflict(
      'enroll-3',
      new Error('enrollment was rejected'),
      async () => {
        throw new Error('network error');
      },
    );
    expect(result).toEqual({ phase: 'rejected' });
  });
});
