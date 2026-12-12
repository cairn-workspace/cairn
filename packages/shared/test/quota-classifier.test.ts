import { describe, expect, it } from 'vitest';
import * as shared from '../src/index.js';

describe('isQuotaOrRateLimitError', () => {
  it('matches structured OAR turn_ended quota and rate-limit records', () => {
    expect(
      shared.isQuotaOrRateLimitError({
        event: 'turn_ended',
        outcome: 'failed',
        failure: 'quota',
      }),
    ).toBe(true);
    expect(
      shared.isQuotaOrRateLimitError({
        event: 'turn_ended',
        outcome: 'failed',
        failure: 'rate_limited',
      }),
    ).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ outcome: 'rate_limited' })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ code: 'quota' })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ code: 'rate_limited' })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ status: 429 })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ outcome: { failure: 'quota' } })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ outcome: { failure: 'rate_limited' } })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ outcome: { code: 'rate_limited' } })).toBe(true);
  });

  it('gives auth failures strict precedence over status 429 and quota text', () => {
    expect(
      shared.isQuotaOrRateLimitError({
        failure: 'auth',
        status: 429,
        code: 'quota',
        message: 'quota token invalid',
      }),
    ).toBe(false);
    expect(
      shared.isQuotaOrRateLimitError({
        outcome: { failure: 'auth' },
        status: 429,
        message: 'too many requests',
      }),
    ).toBe(false);
  });

  it('matches free-text reason, message, error, and code fields', () => {
    expect(shared.isQuotaOrRateLimitError({ reason: 'upstream quota window active' })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ message: 'HTTP 429: too many requests' })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ error: 'API rate_limit hit' })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ message: 'hit rate-limit window' })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ code: 'RateLimitError' })).toBe(true);
    expect(shared.isQuotaOrRateLimitError({ message: 'monthly usage limit hit' })).toBe(true);
  });

  it('rejects non-records, prototype properties, and words merely ending in rate', () => {
    expect(shared.isQuotaOrRateLimitError(null)).toBe(false);
    expect(shared.isQuotaOrRateLimitError(undefined)).toBe(false);
    expect(shared.isQuotaOrRateLimitError('quota')).toBe(false);
    expect(shared.isQuotaOrRateLimitError(['quota'])).toBe(false);
    expect(shared.isQuotaOrRateLimitError({})).toBe(false);
    expect(shared.isQuotaOrRateLimitError({ message: 'failed to generate output' })).toBe(false);
    expect(shared.isQuotaOrRateLimitError({ message: 'failed to generate limit report' })).toBe(
      false,
    );

    const inherited = Object.create({
      failure: 'quota',
      status: 429,
      message: 'too many requests',
    }) as Record<string, unknown>;
    expect(shared.isQuotaOrRateLimitError(inherited)).toBe(false);
  });
});

describe('quotaResetsAtOf', () => {
  it('parses numeric and ISO timestamp fields in precedence order', () => {
    const iso = '2026-12-12T18:00:00.000Z';
    const expectedMs = Date.parse(iso);

    expect(shared.quotaResetsAtOf({ resetsAt: iso })).toBe(expectedMs);
    expect(shared.quotaResetsAtOf({ resetsAt: 1_765_562_400_987.8 })).toBe(1_765_562_400_987);
    expect(shared.quotaResetsAtOf({ retryAt: 1_765_562_500_000, resetAt: 1_765_562_100_000 })).toBe(
      1_765_562_500_000,
    );
    expect(shared.quotaResetsAtOf({ resumesAt: iso })).toBe(expectedMs);
    expect(shared.quotaResetsAtOf({ resetAt: 1_765_562_600_000 })).toBe(1_765_562_600_000);
    expect(shared.quotaResetsAtOf({ retry_at: iso })).toBe(expectedMs);
  });

  it('returns null for invalid dates, non-finite numbers, non-records, and prototype fields', () => {
    expect(shared.quotaResetsAtOf(null)).toBeNull();
    expect(shared.quotaResetsAtOf(undefined)).toBeNull();
    expect(shared.quotaResetsAtOf(['2026-12-12T18:00:00.000Z'])).toBeNull();
    expect(shared.quotaResetsAtOf({})).toBeNull();
    expect(
      shared.quotaResetsAtOf({
        resetsAt: 'not-a-date',
        retryAt: Number.NaN,
        resumesAt: Number.POSITIVE_INFINITY,
      }),
    ).toBeNull();

    const inherited = Object.create({ resetsAt: 1_765_562_400_000 }) as Record<string, unknown>;
    expect(shared.quotaResetsAtOf(inherited)).toBeNull();
  });
});
