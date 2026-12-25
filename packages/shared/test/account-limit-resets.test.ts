import { describe, expect, test } from 'vitest';
import {
  machineAccountEntrySchema,
  machineAccountLimitResetRequestSchema,
  machineStreamEventSchema,
} from '../src/index.js';

describe('account limitResets contract schemas', () => {
  test('machineAccountEntrySchema accepts optional limitResets with available count and reset rows', () => {
    const parsed = machineAccountEntrySchema.parse({
      id: 'acct-1',
      label: 'Primary',
      state: 'signed-in',
      paused: false,
      limitResets: {
        available: 2,
        resets: [
          {
            id: 'reset-1',
            status: 'available',
            title: 'Weekly limit reset',
            expiresAt: 1799000000000,
          },
          { id: 'reset-2', status: 'redeemed' },
        ],
      },
    });
    expect(parsed.limitResets).toEqual({
      available: 2,
      resets: [
        {
          id: 'reset-1',
          status: 'available',
          title: 'Weekly limit reset',
          expiresAt: 1799000000000,
        },
        { id: 'reset-2', status: 'redeemed' },
      ],
    });
  });

  test('machineAccountLimitResetRequestSchema requires non-empty idempotencyKey and optional resetId', () => {
    expect(
      machineAccountLimitResetRequestSchema.parse({
        idempotencyKey: 'idem-key-1',
        resetId: 'reset-1',
      }),
    ).toEqual({ idempotencyKey: 'idem-key-1', resetId: 'reset-1' });
    expect(machineAccountLimitResetRequestSchema.safeParse({ idempotencyKey: '   ' }).success).toBe(
      false,
    );
  });

  test('machineStreamEventSchema accepts machine.account.redeem_limit_reset', () => {
    const parsed = machineStreamEventSchema.parse({
      type: 'machine.account.redeem_limit_reset',
      vendor: 'codex',
      accountId: 'acct-1',
      idempotencyKey: 'idem-key-1',
      resetId: 'reset-1',
      requestId: 'req_1234567890abcdef',
    });
    expect(parsed.type).toBe('machine.account.redeem_limit_reset');
  });
});
