import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_OAUTH_CIPHER_PREFIX,
  type ClaudeSubscriptionQuotaWindow,
  currentQuotaWindows,
} from '../src/models/subscription-list.js';

const DAY_MS = 86_400_000;

describe('subscription-list', () => {
  it('exposes the antigravity OAuth cipher prefix', () => {
    expect(ANTIGRAVITY_OAUTH_CIPHER_PREFIX).toBe('oauth-personal:');
  });

  it('filters quota windows strictly by resetsAt > now or observedAt > now - 24h when resetsAt is null', () => {
    const now = 2_000_000_000;
    const windows: ClaudeSubscriptionQuotaWindow[] = [
      { name: 'future-reset', utilization: 0.4, resetsAt: now + 1, observedAt: now - 10 * DAY_MS },
      { name: 'exact-reset', utilization: 0.5, resetsAt: now, observedAt: now },
      { name: 'past-reset', utilization: 0.9, resetsAt: now - 1, observedAt: now },
      { name: 'null-reset-fresh', utilization: 0.2, resetsAt: null, observedAt: now - DAY_MS + 1 },
      { name: 'null-reset-exact-24h', utilization: 0.3, resetsAt: null, observedAt: now - DAY_MS },
      { name: 'null-reset-stale', utilization: 0.8, resetsAt: null, observedAt: now - DAY_MS - 1 },
    ];

    expect(currentQuotaWindows(windows, now).map((w) => w.name)).toEqual([
      'future-reset',
      'null-reset-fresh',
    ]);
    expect(currentQuotaWindows([], now)).toEqual([]);
  });
});
