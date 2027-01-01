import { describe, expect, it } from 'vitest';
import { classifyOarFailureClass } from '../src/engine/stream-mapper.js';
import {
  isStandaloneQuotaNoticeText,
  normalizeQuotaSignal,
} from '../src/quota/quota-signal-normalizer.js';

const USED_UP_PHRASES = [
  'Credit balance is too low',
  'You are out of credits',
  '402 Payment Required',
  '积分不足',
] as const;

describe('oar-runtime used-up allowance parity', () => {
  it.each(USED_UP_PHRASES)('normalises %s as error and as standalone whole answer', (phrase) => {
    expect(isStandaloneQuotaNoticeText(phrase)).toBe(true);
    const fromError = normalizeQuotaSignal({ vendor: 'doubao', text: phrase, now: 1_000 });
    expect(fromError?.kind).toBe('rate_limited');
    const fromAnswer = normalizeQuotaSignal({
      vendor: 'doubao',
      text: phrase,
      standalone: true,
      now: 1_000,
    });
    expect(fromAnswer?.kind).toBe('rate_limited');
    expect(classifyOarFailureClass({ reason: phrase })).toBe('billing');
  });

  it('normalises HTTP 402 status even without body text', () => {
    const signal = normalizeQuotaSignal({ vendor: 'claude', status: 402, now: 1_000 });
    expect(signal?.kind).toBe('rate_limited');
  });
});
