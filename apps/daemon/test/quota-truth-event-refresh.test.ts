import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type AccountUsageWindow, utcInstantFromDate } from '@botiverse/oar';
import type { AccountState, MachineAccountQuotaSync } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { startRunnerLogin } from '../src/engine/oar/runner-accounts/login.js';
import { ProgressiveVendorCache } from '../src/engine/oar/runner-accounts/progressive-cache.js';
import { EventQuotaRefresher } from '../src/engine/oar/runner-accounts/quota-event-refresh.js';
import { QuotaRateLimitTracker } from '../src/engine/oar/runner-accounts/quota-refresh-policy.js';
import {
  type ProbedUsageRecord,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredAccountMeta,
  type StoredVendorState,
} from '../src/engine/oar/runner-accounts/types.js';
import { RunnerAccountsManager } from '../src/engine/oar/runner-accounts.js';

const T0 = 1_800_000_000_000;
const tempDirs: string[] = [];

interface RefresherHarnessOptions {
  readonly accountIds: readonly string[];
  readonly accountUsage: NonNullable<RunnerAccountRuntime['accountUsage']>;
  readonly lastPlan?: string;
  readonly resolveFreshPlan?: (
    accountId: string,
    usagePlan: string | undefined,
  ) => Promise<string | undefined>;
  readonly confirmPlan?: (vendor: RunnerAccountVendor, accountId: string, plan: string) => void;
  readonly usageProbeTimeoutMs?: number;
}

function makeWindow(
  id: string,
  name: string,
  usedPercent: number,
  resetsAt?: string,
): AccountUsageWindow {
  const parsedReset = resetsAt !== undefined ? utcInstantFromDate(new Date(resetsAt)) : null;
  return {
    id,
    label: name,
    usedRatio: usedPercent / 100,
    scope: { kind: 'models', name: name.includes('gemini') ? 'Gemini' : 'Claude/GPT' },
    ...(parsedReset ? { resetsAt: parsedReset } : {}),
  };
}

function makeEventHarness(options: RefresherHarnessOptions) {
  const clock = { now: T0 };
  const vendors: Partial<Record<RunnerAccountVendor, StoredVendorState>> = {
    antigravity: {
      activeAccountId: options.accountIds[0] ?? null,
      order: [...options.accountIds],
      accounts: Object.fromEntries(
        options.accountIds.map((id) => [
          id,
          {
            id,
            label: id,
            paused: false,
            lastIdentity: `${id}@example.com`,
            ...(options.lastPlan !== undefined ? { lastPlan: options.lastPlan } : {}),
          } satisfies StoredAccountMeta,
        ]),
      ),
    },
  };
  const lastProbedUsage = new Map<string, ProbedUsageRecord>();
  const lastProbedStates = new Map<string, AccountState>();
  const rateLimitTracker = new QuotaRateLimitTracker();
  const progressive = new ProgressiveVendorCache(() => {});
  const notifyObserved = vi.fn();
  const runtime: RunnerAccountRuntime = {
    installation: vi.fn<NonNullable<RunnerAccountRuntime['installation']>>(async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/agy',
      version: '1.6.4',
    })),
    accountUsage: vi.fn(options.accountUsage),
    listModels: vi.fn<NonNullable<RunnerAccountRuntime['listModels']>>(async () => ({
      kind: 'ok',
      models: [],
    })),
    login: vi.fn<NonNullable<RunnerAccountRuntime['login']>>(),
  };
  const runtimes = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v): [RunnerAccountVendor, RunnerAccountRuntime] => [
      v,
      v === 'antigravity' ? runtime : { installation: async () => ({ kind: 'not_found' }) },
    ]),
  ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;

  const refresher = new EventQuotaRefresher({
    now: () => clock.now,
    probeTimeoutMs: 2_000,
    usageProbeTimeoutMs: options.usageProbeTimeoutMs ?? 2_000,
    runtimes,
    vendors: () => vendors as Record<RunnerAccountVendor, StoredVendorState>,
    lastProbedStates,
    lastProbedUsage,
    rateLimitTracker,
    progressive,
    accountCliEnv: (_v, id) => ({ HOME: `/tmp/home-${id}` }),
    cachedAccountState: () => 'signed-in',
    notifyObserved,
    ...(options.resolveFreshPlan !== undefined
      ? { resolveFreshPlan: options.resolveFreshPlan }
      : {}),
    ...(options.confirmPlan !== undefined ? { confirmPlan: options.confirmPlan } : {}),
  });

  const getSync = (accountId: string): MachineAccountQuotaSync | undefined =>
    refresher.getQuotaSync('antigravity', accountId);

  return {
    refresher,
    getSync,
    lastProbedUsage,
    progressive,
    vendors,
    advance: async (ms: number) => {
      clock.now += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
    dispose: () => refresher.dispose(),
  };
}

describe('Antigravity quota truth regressions (red on parent)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('gate retries a failed probe after 60s/120s instead of 10m/30m lockout', async () => {
    let calls = 0;
    const h = makeEventHarness({
      accountIds: ['a1'],
      accountUsage: async () => {
        calls += 1;
        throw new Error('cli failed');
      },
    });

    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(calls).toBe(1);

    // Parent locks for 10m after the very first failure.
    await h.advance(61_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(calls).toBe(2);

    // Second consecutive failure must allow retry within 120s, not 10m/30m.
    await h.advance(121_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(calls).toBe(3);
    h.dispose();
  });

  test('failed probe exposes non-refreshing quotaSync with lastError and bounded nextRetryAt', async () => {
    let mode: 'reject' | 'hang' = 'reject';
    const h = makeEventHarness({
      accountIds: ['a1'],
      usageProbeTimeoutMs: 500,
      accountUsage: async () => {
        if (mode === 'reject') throw new Error('cli failed immediately');
        return await new Promise<never>(() => {});
      },
    });
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();

    const afterReject = h.getSync('a1');
    expect(afterReject).toBeDefined();
    expect(afterReject?.refreshing).toBe(false);
    expect(afterReject?.lastError).toBe('failed');
    expect(afterReject?.nextRetryAt).toBeDefined();
    expect((afterReject?.nextRetryAt ?? 0) - T0).toBeLessThanOrEqual(120_000);

    await h.advance(61_000);
    mode = 'hang';
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    expect(h.getSync('a1')?.refreshing).toBe(true);
    await h.advance(600);
    await h.refresher.whenIdle();
    const afterTimeout = h.getSync('a1');
    expect(afterTimeout?.refreshing).toBe(false);
    expect(afterTimeout?.lastError).toBe('timeout');
    h.dispose();
  });

  test('default event-quota concurrency is 4 instead of 2', async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const h = makeEventHarness({
      accountIds: ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'],
      accountUsage: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve();
          });
        });
        return { kind: 'available', rateLimited: false, windows: [] };
      },
    });

    h.refresher.ensureFresh({ trigger: 'panel_open' });
    await vi.waitFor(() => expect(peak).toBe(4));
    expect(releases.length).toBe(4);
    for (const release of releases.splice(0)) release();
    for (let i = 0; i < 6; i += 1) {
      for (const release of releases.splice(0)) release();
      await h.advance(20);
    }
    await h.refresher.whenIdle();
    expect(peak).toBe(4);
    h.dispose();
  });

  test('partial non-empty /usage response keeps omitted unexpired windows instead of dropping them', async () => {
    const future5h = new Date(T0 + 3 * 3_600_000).toISOString();
    const futureWeek = new Date(T0 + 5 * 24 * 3_600_000).toISOString();
    const fourWindows = [
      makeWindow('gemini-5h', 'gemini-5h', 10, future5h),
      makeWindow('gemini-weekly', 'gemini-weekly', 20, futureWeek),
      makeWindow('3p-5h', '3p-5h', 15, future5h),
      makeWindow('3p-weekly', '3p-weekly', 25, futureWeek),
    ];
    let partialMode = false;
    const h = makeEventHarness({
      accountIds: ['a1'],
      accountUsage: async () => ({
        kind: 'available',
        rateLimited: false,
        windows: partialMode ? [makeWindow('gemini-5h', 'gemini-5h', 50, future5h)] : fourWindows,
      }),
    });

    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(h.lastProbedUsage.get('antigravity:a1')?.usage.windows).toHaveLength(4);

    partialMode = true;
    await h.advance(11 * 60_000);
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();

    const stored = h.lastProbedUsage.get('antigravity:a1')?.usage.windows ?? [];
    expect(stored.map((w) => w.id).sort()).toEqual([
      '3p-5h',
      '3p-weekly',
      'gemini-5h',
      'gemini-weekly',
    ]);
    expect(stored.find((w) => w.id === 'gemini-5h')?.usedPercent).toBe(50);
    expect(h.getSync('a1')?.partial).toBe(true);
    h.dispose();
  });

  test('/usage success resolves fresh tier plan and confirms lastPlan instead of stale Starter', async () => {
    const confirmPlan = vi.fn();
    const resolveFreshPlan = vi.fn(async () => 'Google AI Pro');
    const h = makeEventHarness({
      accountIds: ['a1'],
      lastPlan: 'Antigravity Starter Quota',
      resolveFreshPlan,
      confirmPlan,
      accountUsage: async () => ({
        kind: 'available',
        rateLimited: false,
        windows: [makeWindow('gemini-5h', 'gemini-5h', 5, new Date(T0 + 3_600_000).toISOString())],
      }),
    });

    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();

    expect(resolveFreshPlan).toHaveBeenCalledWith('a1', undefined);
    expect(confirmPlan).toHaveBeenCalledWith('antigravity', 'a1', 'Google AI Pro');
    const entry = h.progressive.snapshot().antigravity?.accounts.find((e) => e.id === 'a1');
    expect(entry?.plan).toBe('Google AI Pro');
    h.dispose();
  });

  test('startRunnerLogin import completion invokes onAccountSignedIn with the new account id', async () => {
    const onAccountSignedIn = vi.fn();
    const events: string[] = [];
    const ctx = {
      vendor: 'antigravity',
      pendingSignOuts: new Map<string, Promise<void>>(),
      vendors: {
        antigravity: { activeAccountId: null, order: [], accounts: {}, system: undefined },
      },
      activeLogins: new Map(),
      isLoginCancelled: () => false,
      importHostLogin: async () => 'acct-fresh-1',
      onAccountSignedIn,
    } as unknown as Parameters<typeof startRunnerLogin>[0];

    await startRunnerLogin(ctx, {
      loginId: 'login-test-1',
      vendor: 'antigravity',
      mode: 'import',
      onEvent: async (ev) => {
        events.push(ev.state);
      },
    });

    expect(events).toEqual(['completed']);
    expect(onAccountSignedIn).toHaveBeenCalledWith('antigravity', 'acct-fresh-1');
  });

  test('manager snapshots attach quotaSync to Antigravity accounts and reset clears persisted lastPlan', async () => {
    vi.useRealTimers();
    const home = mkdtempSync(join(tmpdir(), 'cairn-quota-truth-mgr-'));
    tempDirs.push(home);
    const manager = new RunnerAccountsManager({
      home,
      now: () => T0,
      runtimes: {
        antigravity: {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/agy',
            version: '1.6.4',
          }),
          authStatus: async () => ({
            kind: 'logged_in',
            source: 'mock',
            account: { email: 'u@example.com' },
          }),
          accountUsage: async () => ({ kind: 'unsupported' }),
          listModels: async () => ({ kind: 'ok', models: [] }),
        },
      },
    });
    const meta = manager.ensureAccount('antigravity', 'acct-starter', 'Starter', {
      identity: 'u@example.com',
      plan: 'Antigravity Starter Quota',
    });
    expect(meta.lastPlan).toBe('Antigravity Starter Quota');

    await manager.snapshot({ forceRefresh: true });
    const snapshot = manager.cachedSnapshot();
    const entry = snapshot.antigravity?.accounts.find((e) => e.id === 'acct-starter');
    expect(entry?.quotaSync).toBeDefined();
    expect(typeof entry?.quotaSync?.refreshing).toBe('boolean');

    const resetFn = (
      manager as unknown as {
        resetAccountProbeCache?: (v: 'antigravity', id: string) => void;
      }
    ).resetAccountProbeCache;
    expect(typeof resetFn).toBe('function');
    resetFn?.call(manager, 'antigravity', 'acct-starter');

    // Find state.json on disk and verify lastPlan was purged so re-auth cannot resurrect Starter.
    const foundStatePaths: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, name.name);
        if (name.isDirectory()) walk(full);
        else if (name.name === 'state.json') foundStatePaths.push(full);
      }
    };
    walk(home);
    expect(foundStatePaths.length).toBeGreaterThan(0);
    const persisted = JSON.parse(readFileSync(foundStatePaths[0] as string, 'utf8')) as {
      vendors?: Record<string, { accounts?: Record<string, { lastPlan?: string }> }>;
    };
    expect(persisted.vendors?.antigravity?.accounts?.['acct-starter']?.lastPlan).toBeUndefined();
  });
});
