import type { MachineAccountEntry, MachineAccountUsage } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import {
  AutoProbeQuotaSyncTracker,
  attachVendorQuotaSync,
  extractRetryAfterMs,
  isUsageRateLimitError,
  QuotaRateLimitTracker,
  shouldProbeAccountUsage,
  vendorQuotaRefreshMode,
  withAutoProbeSyncOptions,
} from '../src/engine/oar/runner-accounts/quota-refresh-policy.js';

const T0 = 1_800_000_000_000;

function usageWithWindow(usedPercent: number, resetsAt?: string): MachineAccountUsage {
  return {
    updatedAt: T0,
    windows: [
      {
        id: 'w1',
        name: 'Primary',
        usedPercent,
        ...(resetsAt !== undefined ? { resetsAt } : {}),
      },
    ],
  };
}

describe('quota-refresh-policy contract & mutation coverage', () => {
  test('vendorQuotaRefreshMode returns manual for event-driven antigravity and doubao', () => {
    expect(vendorQuotaRefreshMode('antigravity')).toBe('manual');
    expect(vendorQuotaRefreshMode('doubao')).toBe('manual');
    expect(vendorQuotaRefreshMode('claude')).toBe('auto');
    expect(vendorQuotaRefreshMode('codex')).toBe('auto');
    expect(vendorQuotaRefreshMode('devin')).toBe('auto');
    expect(vendorQuotaRefreshMode('opencode')).toBe('auto');
    expect(vendorQuotaRefreshMode('codebuddy')).toBe('auto');
  });

  test('isUsageRateLimitError inspects status, message, reason, detail, cause chain, and raw strings', () => {
    expect(isUsageRateLimitError({ status: 429 })).toBe(true);
    expect(isUsageRateLimitError({ statusCode: 429 })).toBe(true);
    expect(isUsageRateLimitError(new Error('HTTP 429 Too Many Requests'))).toBe(true);
    expect(isUsageRateLimitError(new Error('connection reset'))).toBe(false);
    expect(isUsageRateLimitError({ message: 'rate limited by upstream' })).toBe(true);
    expect(isUsageRateLimitError({ message: 429 })).toBe(false);
    expect(isUsageRateLimitError({ reason: 'throttled' })).toBe(true);
    expect(isUsageRateLimitError({ reason: 429 })).toBe(false);
    expect(isUsageRateLimitError({ detail: 'rate-limit exceeded' })).toBe(true);
    expect(isUsageRateLimitError({ detail: null })).toBe(false);
    expect(isUsageRateLimitError({ cause: { cause: { status: 429 } } })).toBe(true);
    expect(isUsageRateLimitError('429 too many requests')).toBe(true);
    expect(isUsageRateLimitError('ordinary failure')).toBe(false);
    expect(isUsageRateLimitError(null)).toBe(false);
    expect(isUsageRateLimitError(undefined)).toBe(false);
    expect(isUsageRateLimitError(429)).toBe(false);

    const cyclic: Record<string, unknown> = { message: 'normal' };
    cyclic.cause = cyclic;
    expect(isUsageRateLimitError(cyclic)).toBe(false);
  });

  test('extractRetryAfterMs parses numeric, string, HTTP-date, header, and nested cause values', () => {
    expect(extractRetryAfterMs({ retryAfterMs: 1234.6 }, T0)).toBe(1235);
    expect(extractRetryAfterMs({ retryAfterMs: -50 }, T0)).toBe(0);
    expect(extractRetryAfterMs({ retryAfterMs: Number.NaN }, T0)).toBeUndefined();
    expect(extractRetryAfterMs({ retryAfter: 12.5 }, T0)).toBe(12_500);
    expect(extractRetryAfterMs({ retryAfter: -3 }, T0)).toBe(0);
    expect(extractRetryAfterMs({ retryAfter: Number.POSITIVE_INFINITY }, T0)).toBeUndefined();
    expect(extractRetryAfterMs({ retryAfter: ' 45 ' }, T0)).toBe(45_000);
    expect(extractRetryAfterMs({ retryAfter: '0' }, T0)).toBe(0);
    expect(extractRetryAfterMs({ retryAfter: '-5' }, T0)).toBe(0);
    expect(extractRetryAfterMs({ retryAfter: '   ' }, T0)).toBeUndefined();
    expect(extractRetryAfterMs({ retryAfter: new Date(T0 + 90_000).toUTCString() }, T0)).toBe(
      90_000,
    );
    expect(extractRetryAfterMs({ retryAfter: new Date(T0 - 5_000).toUTCString() }, T0)).toBe(0);
    expect(extractRetryAfterMs({ retryAfter: 'not-a-date' }, T0)).toBeUndefined();

    const headersObj = new Headers({ 'Retry-After': '30' });
    expect(extractRetryAfterMs({ headers: headersObj }, T0)).toBe(30_000);
    expect(extractRetryAfterMs({ headers: { 'retry-after': '15' } }, T0)).toBe(15_000);
    expect(extractRetryAfterMs({ headers: { 'Retry-After': '20' } }, T0)).toBe(20_000);
    expect(extractRetryAfterMs({ headers: { 'ReTrY-AfTeR': '25' } }, T0)).toBe(25_000);
    expect(extractRetryAfterMs({ headers: { 'retry-after': 99 } }, T0)).toBeUndefined();
    expect(extractRetryAfterMs({ cause: { retryAfter: 7 } }, T0)).toBe(7_000);

    const cyclic: Record<string, unknown> = {};
    cyclic.cause = cyclic;
    expect(extractRetryAfterMs(cyclic, T0)).toBeUndefined();
  });

  test('shouldProbeAccountUsage enforces manual mode, forceRefresh, backoff, reset settle, and vendor TTL boundaries', () => {
    const cached = usageWithWindow(20);
    const probe = (overrides: Partial<Parameters<typeof shouldProbeAccountUsage>[0]>): boolean =>
      shouldProbeAccountUsage({
        vendor: 'claude',
        forceRefresh: false,
        nowMs: T0,
        lastActiveProbeAt: T0,
        cachedUsage: cached,
        rateLimitBlockedUntil: undefined,
        ...overrides,
      });

    expect(
      probe({
        vendor: 'antigravity',
        forceRefresh: true,
        manualRefresh: false,
        cachedUsage: undefined,
        lastActiveProbeAt: undefined,
      }),
    ).toBe(false);
    expect(
      probe({ vendor: 'antigravity', manualRefresh: true, rateLimitBlockedUntil: T0 + 60_000 }),
    ).toBe(true);
    expect(probe({ nowMs: T0 + 10_000, rateLimitBlockedUntil: T0 + 10_001 })).toBe(false);
    expect(
      probe({ forceRefresh: true, nowMs: T0 + 10_000, rateLimitBlockedUntil: T0 + 60_000 }),
    ).toBe(true);
    expect(probe({ nowMs: T0 + 15 * 60_000 - 1 })).toBe(false);
    expect(probe({ nowMs: T0 + 15 * 60_000, rateLimitBlockedUntil: T0 + 15 * 60_000 })).toBe(true);
    expect(probe({ vendor: 'codex', nowMs: T0 + 5 * 60_000 - 1 })).toBe(false);
    expect(probe({ vendor: 'codex', nowMs: T0 + 5 * 60_000 })).toBe(true);
    expect(probe({ vendor: 'codex', lastActiveProbeAt: undefined })).toBe(true);

    const resetAt = T0 + 60_000;
    const exhausted = usageWithWindow(100, new Date(resetAt).toISOString());
    expect(probe({ nowMs: resetAt + 29_999, cachedUsage: exhausted })).toBe(false);
    expect(probe({ nowMs: resetAt + 30_000, cachedUsage: exhausted })).toBe(true);
    expect(
      probe({
        nowMs: resetAt + 30_000,
        lastActiveProbeAt: resetAt + 30_000,
        cachedUsage: exhausted,
      }),
    ).toBe(false);
    expect(
      probe({
        nowMs: resetAt + 30_000,
        cachedUsage: usageWithWindow(99, new Date(resetAt).toISOString()),
      }),
    ).toBe(false);
    expect(
      probe({ nowMs: resetAt + 30_000, cachedUsage: usageWithWindow(100, 'invalid-date') }),
    ).toBe(false);
  });

  test('QuotaRateLimitTracker escalates ladder, caps jitter and retryAfter, and decays on success', () => {
    const tracker = new QuotaRateLimitTracker();
    expect(tracker.blockedUntil('claude:a1')).toBeUndefined();

    expect(tracker.recordRateLimit('claude:a1', T0, undefined, () => 0)).toEqual({
      strikes: 1,
      delayMs: 5 * 60_000,
      blockedUntilMs: T0 + 5 * 60_000,
    });
    expect(tracker.blockedUntil('claude:a1')).toBe(T0 + 5 * 60_000);

    const s2 = tracker.recordRateLimit('claude:a1', T0, undefined, () => 1);
    expect(s2.strikes).toBe(2);
    expect(s2.delayMs).toBe(15 * 60_000 + 2 * 60_000);

    expect(tracker.recordRateLimit('claude:a1', T0, 99 * 60_000, () => 0)).toEqual({
      strikes: 3,
      delayMs: 60 * 60_000,
      blockedUntilMs: T0 + 60 * 60_000,
    });
    expect(tracker.recordRateLimit('claude:a1', T0, Number.NaN, () => 0).strikes).toBe(4);
    expect(tracker.recordRateLimit('claude:a1', T0, -100, () => 0).strikes).toBe(4);

    tracker.recordSuccess('claude:a1');
    expect(tracker.blockedUntil('claude:a1')).toBe(0);
    tracker.recordSuccess('claude:a1');
    tracker.recordSuccess('claude:a1');
    tracker.recordSuccess('claude:a1');
    expect(tracker.blockedUntil('claude:a1')).toBeUndefined();
    tracker.recordSuccess('claude:missing');

    tracker.recordRateLimit('claude:a2', T0, undefined, () => 0);
    tracker.clear('claude:a2');
    expect(tracker.blockedUntil('claude:a2')).toBeUndefined();
  });

  test('AutoProbeQuotaSyncTracker, withAutoProbeSyncOptions, and attachVendorQuotaSync classify and attach sync state', () => {
    const sync = new AutoProbeQuotaSyncTracker();
    expect(sync.getQuotaSync('claude:a1', T0, undefined)).toBeUndefined();
    expect(sync.getQuotaSync('claude:a1', T0, T0)).toBeUndefined();
    expect(sync.getQuotaSync('claude:a1', T0, T0 + 1)).toEqual({
      refreshing: false,
      nextRetryAt: T0 + 1,
      lastError: 'rate_limited',
    });

    sync.recordOutcome('claude:a1', T0, { ok: false, errorCode: 'timeout' });
    expect(sync.getQuotaSync('claude:a1', T0, undefined)).toEqual({
      refreshing: false,
      lastAttemptAt: T0,
      lastError: 'timeout',
    });
    sync.recordOutcome('claude:a1', T0 + 1, { ok: false, detail: 'credentials_missing' });
    expect(sync.getQuotaSync('claude:a1', T0 + 1, undefined)?.lastError).toBe('auth');
    sync.recordOutcome('claude:a1', T0 + 2, { ok: false, detail: 'endpoint unsupported' });
    expect(sync.getQuotaSync('claude:a1', T0 + 2, undefined)?.lastError).toBe('unsupported');
    sync.recordOutcome('claude:a1', T0 + 3, { ok: false, detail: 'boom' });
    expect(sync.getQuotaSync('claude:a1', T0 + 3, undefined)?.lastError).toBe('failed');

    sync.recordOutcome('claude:a1', T0 + 4, { ok: true });
    expect(sync.getQuotaSync('claude:a1', T0 + 4, undefined)).toEqual({
      refreshing: false,
      lastAttemptAt: T0 + 4,
    });
    sync.recordOutcome('claude:a1', T0 + 50, { ok: true });
    expect(sync.getQuotaSync('claude:a1', T0 + 50, undefined)?.lastAttemptAt).toBe(T0 + 4);

    sync.recordOutcome('claude:neg', -10, { ok: true });
    expect(sync.getQuotaSync('claude:neg', 0, undefined)?.lastAttemptAt).toBe(0);
    sync.clear('claude:neg');
    expect(sync.getQuotaSync('claude:neg', 0, undefined)).toBeUndefined();

    const upstream = vi.fn();
    const passthrough = { forceRefresh: true, onUsageOutcome: upstream };
    expect(withAutoProbeSyncOptions('antigravity', 'a1', sync, () => T0, passthrough)).toBe(
      passthrough,
    );
    expect(withAutoProbeSyncOptions('doubao', 'a1', sync, () => T0, passthrough)).toBe(passthrough);

    const wrapped = withAutoProbeSyncOptions('codex', 'c1', sync, () => T0 + 99, passthrough);
    wrapped?.onUsageOutcome?.({ ok: false, errorCode: 'rate_limited' });
    expect(upstream).toHaveBeenCalledWith({ ok: false, errorCode: 'rate_limited' });
    expect(sync.getQuotaSync('codex:c1', T0 + 99, undefined)?.lastError).toBe('rate_limited');

    const rateTracker = new QuotaRateLimitTracker();
    const entry: MachineAccountEntry = {
      id: 'c1',
      label: 'Codex',
      state: 'signed-in',
      paused: false,
    };
    const eventSyncOf = vi.fn(() => ({ refreshing: true }));
    expect(
      attachVendorQuotaSync('antigravity', [entry], eventSyncOf, sync, rateTracker, T0 + 99)[0]
        ?.quotaSync,
    ).toEqual({
      refreshing: true,
    });
    const codexAttached = attachVendorQuotaSync(
      'codex',
      [entry, { ...entry, id: 'c2' }],
      eventSyncOf,
      sync,
      rateTracker,
      T0 + 99,
    );
    expect(codexAttached[0]?.quotaSync?.lastError).toBe('rate_limited');
    expect(codexAttached[1]?.quotaSync).toBeUndefined();
  });
});
