import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountUsageSnapshot } from '@botiverse/oar';
import { utcInstantFromDate } from '@botiverse/oar';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/engine/oar/runner-accounts.js';

const T0 = 1_800_000_000_000;
const tempDirs: string[] = [];

function iso(ms: number) {
  const parsed = utcInstantFromDate(new Date(ms));
  if (parsed === null) throw new Error('bad instant');
  return parsed;
}

function availableUsage(usedRatio: number, clock: number): AccountUsageSnapshot {
  return {
    kind: 'available',
    rateLimited: false,
    windows: [
      {
        id: 'five-hour',
        label: 'Five Hour',
        usedRatio,
        durationMs: 5 * 3_600_000,
        scope: { kind: 'models', name: 'Models' },
        resetsAt: iso(clock + 3_600_000),
      },
    ],
  } as AccountUsageSnapshot;
}

function setup(
  vendor: 'antigravity' | 'doubao',
  accountUsage: () => Promise<AccountUsageSnapshot>,
  onChange?: () => void,
) {
  const home = mkdtempSync(join(tmpdir(), `cairn-9424-${vendor}-`));
  tempDirs.push(home);
  let clock = T0;
  const runtime: RunnerAccountRuntime = {
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: vendor === 'antigravity' ? '/usr/local/bin/agy' : '/usr/local/bin/doubao',
      version: '1.6.4',
    }),
    authStatus: async () =>
      ({
        kind: 'logged_in',
        source: 'mock',
        account: { email: `${vendor}@example.com`, plan: 'pro' },
      }) as never,
    listModels: async () => ({
      kind: 'ok',
      models: [{ id: vendor === 'antigravity' ? 'gemini-3-pro' : 'doubao-seed', label: vendor }],
    }),
    login: async () => ({ kind: 'logged_in' }),
    accountUsage,
  } as RunnerAccountRuntime;
  const manager = new RunnerAccountsManager({
    home,
    now: () => clock,
    runtimes: { [vendor]: runtime },
    ...(onChange !== undefined ? { onChange } : {}),
  });
  const acct = manager.ensureAccount(vendor, `${vendor}-1`, vendor);
  return {
    manager,
    acct,
    getClock: () => clock,
    tick: (ms: number) => {
      clock += ms;
    },
  };
}

async function flushMicrotasks(turns = 50): Promise<void> {
  for (let i = 0; i < turns; i += 1) await Promise.resolve();
}

describe('RunnerAccountsManager EventQuotaRefresher latch reset', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('re-login on Antigravity clears stale unsupported latch so post-login ensureFreshQuota runs', async () => {
    let mode: 'unsupported' | 'available' = 'unsupported';
    let clockRef = T0;
    const accountUsage = vi.fn(
      async (): Promise<AccountUsageSnapshot> =>
        mode === 'unsupported'
          ? ({ kind: 'unsupported', reason: 'quota_unavailable' } as AccountUsageSnapshot)
          : availableUsage(0.42, clockRef),
    );
    const { manager, acct, getClock, tick } = setup('antigravity', accountUsage);
    await manager.snapshot({ forceRefresh: false });

    expect(
      manager.ensureFreshQuota({
        vendor: 'antigravity',
        accountIds: [acct.id],
        trigger: 'panel_open',
      }).scheduled,
    ).toEqual([acct.id]);
    await flushMicrotasks();
    expect(accountUsage).toHaveBeenCalledTimes(1);
    expect(
      manager.ensureFreshQuota({
        vendor: 'antigravity',
        accountIds: [acct.id],
        trigger: 'manual_refresh',
      }).skipped[`antigravity:${acct.id}`],
    ).toBe('unsupported');

    mode = 'available';
    tick(1_000);
    clockRef = getClock();
    await manager.startLogin({
      loginId: 'relogin-ag-1',
      vendor: 'antigravity',
      accountId: acct.id,
      onEvent: () => {},
    });
    await flushMicrotasks(60);

    expect(accountUsage).toHaveBeenCalledTimes(2);
    const after = manager.cachedSnapshot().antigravity?.accounts.find((a) => a.id === acct.id);
    expect(after?.usage?.windows[0]?.usedPercent).toBe(42);
    expect(after?.quotaSync?.lastError).toBeUndefined();
    expect(after?.quotaSync?.nextRetryAt).toBe(clockRef + 600_000);
  });

  test('successful manual refreshAccountQuota on Antigravity clears stale unsupported latch before onChange', async () => {
    let mode: 'unsupported' | 'available' = 'unsupported';
    let clockRef = T0;
    const accountUsage = vi.fn(
      async (): Promise<AccountUsageSnapshot> =>
        mode === 'unsupported'
          ? ({ kind: 'unsupported', reason: 'quota_unavailable' } as AccountUsageSnapshot)
          : availableUsage(0.31, clockRef),
    );
    let recordChanges = false;
    const seen: Array<{ lastError?: string; nextRetryAt?: number } | undefined> = [];
    let mgrRef: RunnerAccountsManager | undefined;
    let acctIdRef = '';
    const { manager, acct, getClock, tick } = setup('antigravity', accountUsage, () => {
      if (recordChanges && mgrRef !== undefined) {
        seen.push(
          mgrRef.cachedSnapshot().antigravity?.accounts.find((a) => a.id === acctIdRef)?.quotaSync,
        );
      }
    });
    mgrRef = manager;
    acctIdRef = acct.id;
    await manager.snapshot({ forceRefresh: false });

    manager.ensureFreshQuota({
      vendor: 'antigravity',
      accountIds: [acct.id],
      trigger: 'panel_open',
    });
    await flushMicrotasks();
    expect(
      manager.cachedSnapshot().antigravity?.accounts.find((a) => a.id === acct.id)?.quotaSync
        ?.lastError,
    ).toBe('unsupported');
    recordChanges = true;

    mode = 'available';
    tick(1_000);
    clockRef = getClock();
    const res = await manager.refreshAccountQuota('antigravity', acct.id);
    expect(res.ok).toBe(true);
    expect(res.usage?.windows[0]?.usedPercent).toBe(31);

    const after = manager.cachedSnapshot().antigravity?.accounts.find((a) => a.id === acct.id);
    expect(after?.quotaSync?.lastError).toBeUndefined();
    expect(after?.quotaSync?.nextRetryAt).toBeUndefined();
    expect(seen.at(-1)?.lastError).toBeUndefined();
    expect(seen.at(-1)?.nextRetryAt).toBeUndefined();
  });

  test('successful manual refreshAccountQuota on Doubao clears stale auth latch', async () => {
    let mode: 'auth' | 'available' = 'auth';
    let clockRef = T0;
    const accountUsage = vi.fn(
      async (): Promise<AccountUsageSnapshot> =>
        mode === 'auth' ? { kind: 'reauth_required' } : availableUsage(0.18, clockRef),
    );
    const { manager, acct, getClock, tick } = setup('doubao', accountUsage);
    await manager.snapshot({ forceRefresh: false });

    manager.ensureFreshQuota({ vendor: 'doubao', accountIds: [acct.id], trigger: 'panel_open' });
    await flushMicrotasks();
    expect(
      manager.cachedSnapshot().doubao?.accounts.find((a) => a.id === acct.id)?.quotaSync?.lastError,
    ).toBe('auth');

    mode = 'available';
    tick(1_000);
    clockRef = getClock();
    const res = await manager.refreshAccountQuota('doubao', acct.id);
    expect(res.ok).toBe(true);
    expect(res.usage?.windows[0]?.usedPercent).toBe(18);

    const after = manager.cachedSnapshot().doubao?.accounts.find((a) => a.id === acct.id);
    expect(after?.quotaSync?.lastError).toBeUndefined();
    expect(after?.quotaSync?.nextRetryAt).toBeUndefined();
  });

  test('failed manual refreshAccountQuota preserves existing EventQuotaRefresher error latch', async () => {
    const accountUsage = vi.fn(
      async (): Promise<AccountUsageSnapshot> =>
        ({ kind: 'unsupported', reason: 'quota_unavailable' }) as AccountUsageSnapshot,
    );
    const { manager, acct, tick } = setup('antigravity', accountUsage);
    await manager.snapshot({ forceRefresh: false });

    manager.ensureFreshQuota({
      vendor: 'antigravity',
      accountIds: [acct.id],
      trigger: 'panel_open',
    });
    await flushMicrotasks();

    tick(1_000);
    const res = await manager.refreshAccountQuota('antigravity', acct.id);
    expect(res.ok).toBe(false);
    expect(
      manager.cachedSnapshot().antigravity?.accounts.find((a) => a.id === acct.id)?.quotaSync
        ?.lastError,
    ).toBe('unsupported');
  });
});
