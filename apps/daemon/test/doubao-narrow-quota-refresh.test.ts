import { describe, expect, test, vi } from 'vitest';
import { ProgressiveVendorCache } from '../src/runtime/oar/runner-accounts/progressive-cache.js';
import { EventQuotaRefresher } from '../src/runtime/oar/runner-accounts/quota-event-refresh.js';
import { QuotaRateLimitTracker } from '../src/runtime/oar/runner-accounts/quota-refresh-policy.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredVendorState,
} from '../src/runtime/oar/runner-accounts/types.js';
import { normalizeUsageWindows } from '../src/runtime/oar/runner-accounts/usage-record.js';

function emptyVendors(): Record<RunnerAccountVendor, StoredVendorState> {
  return Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v) => [v, { activeAccountId: null, order: [], accounts: {} }]),
  ) as unknown as Record<RunnerAccountVendor, StoredVendorState>;
}

describe('doubao narrow event quota refresher and window naming', () => {
  test('skips installation probe, caps timeout to 15s, records auth error, schedules both vendors', async () => {
    const vendors = emptyVendors();
    vendors.antigravity.accounts.agy1 = {
      id: 'agy1',
      label: 'A1',
      paused: false,
    };
    vendors.antigravity = { ...vendors.antigravity, order: ['agy1'] };
    vendors.doubao.accounts.db1 = { id: 'db1', label: 'D1', paused: false };
    vendors.doubao = { ...vendors.doubao, order: ['db1'] };

    const dbInstall = vi.fn(async () => ({
      kind: 'available' as const,
      id: 'doubao',
      command: 'doubao',
      via: 'executable' as const,
    }));
    let seenTimeout = 0;
    const dbUsage = vi.fn(async (_i: unknown, opts?: { timeoutMs?: number }) => {
      seenTimeout = opts?.timeoutMs ?? 0;
      return { kind: 'reauth_required', reason: 'credentials_missing' };
    });
    const agyUsage = vi.fn(async () => ({
      kind: 'available',
      windows: [{ id: 'w1', name: '5h', usedPercent: 20 }],
    }));
    const stub: RunnerAccountRuntime = {
      installation: async () => ({
        kind: 'available',
        id: 'stub',
        command: 'stub',
        via: 'executable',
      }),
    };

    const refresher = new EventQuotaRefresher({
      now: () => 1_700_000_000_000,
      probeTimeoutMs: 45_000,
      usageProbeTimeoutMs: 60_000,
      runtimes: {
        ...(Object.fromEntries(RUNNER_ACCOUNT_VENDORS.map((v) => [v, stub])) as Record<
          RunnerAccountVendor,
          RunnerAccountRuntime
        >),
        antigravity: { ...stub, accountUsage: agyUsage as RunnerAccountRuntime['accountUsage'] },
        doubao: {
          installation: dbInstall as RunnerAccountRuntime['installation'],
          accountUsage: dbUsage as RunnerAccountRuntime['accountUsage'],
        },
      },
      vendors: () => vendors,
      lastProbedStates: new Map([
        ['antigravity:agy1', 'signed-in'],
        ['doubao:db1', 'signed-in'],
      ]),
      lastProbedUsage: new Map(),
      rateLimitTracker: new QuotaRateLimitTracker(),
      progressive: new ProgressiveVendorCache(() => {}),
      accountCliEnv: (_v, id) => ({ DOUBAO_WEB_SESSION_FILE: `/tmp/${id}/web-session.json` }),
      cachedAccountState: () => 'signed-in',
      notifyObserved: () => {},
    });

    const res = refresher.ensureFresh({ trigger: 'panel_open' });
    expect(res.scheduled).toEqual(['agy1', 'db1']);
    await refresher.whenIdle();
    expect(dbInstall).not.toHaveBeenCalled();
    expect(seenTimeout).toBeLessThanOrEqual(15_000);
    expect(refresher.getQuotaSync('doubao', 'db1').lastError).toBe('auth');
    expect(refresher.getQuotaSync('antigravity', 'agy1').lastError).toBeUndefined();
  });

  test('normalizeUsageWindows prefers explicit name over id while preserving canonical id over label', () => {
    const out = normalizeUsageWindows([
      { id: 'rolling_5h', name: '5小时额度', label: 'Fallback', usedPercent: 40 },
      { id: 'weekly_pool', label: '每周额度', usedPercent: 10 },
      { label: '纯标签额度', usedPercent: 15 },
      { id: 'only_id', usedPercent: 5 },
    ]);
    expect(out.map((w) => w.name)).toEqual(['5小时额度', 'weekly_pool', '纯标签额度', 'only_id']);
  });
});
