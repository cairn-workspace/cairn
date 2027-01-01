import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_CHANGE_ERRORS,
  ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL,
  accountChangeRequestIdSchema,
  machineAccountChangeReplySchema,
  machineAccountLimitResetRequestSchema,
  RUNNER_ACCOUNT_CHANGE_REFUSALS,
  runnerAccountChangeResultSchema,
} from '../src/protocol/account-change-wire.js';

describe('account-change-wire', () => {
  it('enforces protocol floor, request ID regex bounds, and canonical error codes', () => {
    expect(ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL).toBe(8);
    expect(ACCOUNT_CHANGE_ERRORS.quotaRateLimited).toBe('account-quota-rate-limited');
    expect(ACCOUNT_CHANGE_ERRORS.runnerOutdated).toBe('account-change-runner-outdated');

    expect(accountChangeRequestIdSchema.parse('a'.repeat(16))).toBe('a'.repeat(16));
    expect(accountChangeRequestIdSchema.parse('A_b-09'.repeat(11).slice(0, 64))).toHaveLength(64);
    for (const invalid of [
      'a'.repeat(15),
      'a'.repeat(65),
      'invalid.char!1234',
      'has space 123456',
    ]) {
      expect(accountChangeRequestIdSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates strict runnerAccountChangeResultSchema, machineAccountChangeReplySchema, and limit reset requests', () => {
    expect(runnerAccountChangeResultSchema.parse({ status: 'done' })).toEqual({ status: 'done' });
    expect(runnerAccountChangeResultSchema.safeParse({ status: 'done', extra: 1 }).success).toBe(
      false,
    );

    for (const refusal of RUNNER_ACCOUNT_CHANGE_REFUSALS) {
      expect(
        runnerAccountChangeResultSchema.parse({ status: 'refused', refusal, detail: 'info' }),
      ).toEqual({ status: 'refused', refusal, detail: 'info' });
    }
    expect(
      runnerAccountChangeResultSchema.safeParse({
        status: 'refused',
        refusal: 'quota-timeout',
        detail: 'd'.repeat(501),
      }).success,
    ).toBe(false);
    expect(
      runnerAccountChangeResultSchema.safeParse({
        status: 'refused',
        refusal: 'unknown-refusal',
        detail: '',
      }).success,
    ).toBe(false);

    expect(
      machineAccountChangeReplySchema.parse({
        connectionId: 'conn-1',
        result: { status: 'done' },
      }),
    ).toEqual({ connectionId: 'conn-1', result: { status: 'done' } });
    expect(
      machineAccountChangeReplySchema.safeParse({
        connectionId: '',
        result: { status: 'done' },
      }).success,
    ).toBe(false);
    expect(
      machineAccountChangeReplySchema.safeParse({
        connectionId: 'conn-1',
        result: { status: 'done' },
        extra: true,
      }).success,
    ).toBe(false);

    expect(
      machineAccountLimitResetRequestSchema.parse({
        idempotencyKey: '  key-1  ',
        resetId: '  rst-1  ',
      }),
    ).toEqual({ idempotencyKey: 'key-1', resetId: 'rst-1' });
    expect(machineAccountLimitResetRequestSchema.safeParse({ idempotencyKey: '   ' }).success).toBe(
      false,
    );
    expect(
      machineAccountLimitResetRequestSchema.safeParse({
        idempotencyKey: 'k',
        resetId: 'r'.repeat(129),
      }).success,
    ).toBe(false);
  });
});
