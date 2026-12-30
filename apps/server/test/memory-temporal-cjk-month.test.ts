import { describe, expect, test } from 'vitest';
import {
  extractTemporalPeriodTokens,
  matchesTemporalPeriod,
} from '../src/memory/memory-temporal.js';

describe('memory-temporal CJK month boundary matching', () => {
  test('does not match 12月 when querying 2月 or 11月 when querying 1月', () => {
    const febTokens = extractTemporalPeriodTokens('2月之前发生了什么');
    expect(febTokens.has('2月')).toBe(true);
    expect(matchesTemporalPeriod(new Set(), febTokens, '12月发布了 v2.0')).toBe(false);
    expect(matchesTemporalPeriod(new Set(), febTokens, '2月发布了 v1.0')).toBe(true);

    const janTokens = extractTemporalPeriodTokens('1月以后的计划');
    expect(janTokens.has('1月')).toBe(true);
    expect(matchesTemporalPeriod(new Set(), janTokens, '11月完成了迁移')).toBe(false);
    expect(matchesTemporalPeriod(new Set(), janTokens, '1月完成了迁移')).toBe(true);
  });

  test('normalizes leading-zero CJK months and ignores out-of-range month numbers', () => {
    const paddedTokens = extractTemporalPeriodTokens('2026年02月之前的变化');
    expect(paddedTokens.has('2月')).toBe(true);
    expect(matchesTemporalPeriod(new Set(), paddedTokens, '2026年2月上线')).toBe(true);
    expect(matchesTemporalPeriod(new Set(), paddedTokens, '2026年02月上线')).toBe(true);
    expect(matchesTemporalPeriod(new Set(), paddedTokens, '2026年12月上线')).toBe(false);

    const invalidTokens = extractTemporalPeriodTokens('0月和13月以及123月');
    expect(invalidTokens.size).toBe(0);
  });
});
