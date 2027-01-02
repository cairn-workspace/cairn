import { describe, expect, it } from 'vitest';
import {
  isAllowanceExhaustedErrorText,
  isQuotaOrRateLimitError,
  isStandaloneAllowanceExhaustedText,
} from '../src/index.js';

const USED_UP_PHRASES = [
  'Credit balance is too low',
  'You are out of credits',
  '402 Payment Required',
  '积分不足',
  '今日免费次数已用尽',
  'Free usage limit reached. Connect a provider to keep going.',
  'Free usage exceeded, subscribe to continue',
  "You've run out of usage",
  '已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)',
  '已达本月使用上限',
] as const;

describe('used-up allowance SSOT recognition', () => {
  it.each(USED_UP_PHRASES)(
    'recognises %s in error text, standalone answers, and quota payloads',
    (phrase) => {
      expect(isAllowanceExhaustedErrorText(phrase)).toBe(true);
      expect(isStandaloneAllowanceExhaustedText(phrase)).toBe(true);
      expect(isQuotaOrRateLimitError({ message: phrase })).toBe(true);
      expect(isQuotaOrRateLimitError({ reason: phrase })).toBe(true);
    },
  );

  it('recognises billing failure and HTTP 402 while preserving auth precedence', () => {
    expect(isQuotaOrRateLimitError({ failure: 'billing' })).toBe(true);
    expect(isQuotaOrRateLimitError({ status: 402 })).toBe(true);
    expect(isQuotaOrRateLimitError({ code: '402' })).toBe(true);
    expect(
      isQuotaOrRateLimitError({
        failure: 'auth',
        status: 402,
        message: 'Credit balance is too low',
      }),
    ).toBe(false);
  });

  it('does not flag ordinary multi-sentence prose or code blocks as standalone allowance notices', () => {
    expect(
      isStandaloneAllowanceExhaustedText(
        'I updated the error handler so 402 Payment Required triggers failover cleanly.',
      ),
    ).toBe(false);
    expect(isStandaloneAllowanceExhaustedText('```text\nCredit balance is too low\n```')).toBe(
      false,
    );
    expect(
      isStandaloneAllowanceExhaustedText('Credit balance is too low\n\nSecond paragraph'),
    ).toBe(false);
  });
});
