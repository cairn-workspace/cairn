import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountUsageSnapshot } from '@botiverse/oar';
import { utcInstantFromDate } from '@botiverse/oar';
import { claudeRuntime } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type ProbeAccountContext,
  probeRunnerAccount,
} from '../src/engine/oar/runner-accounts/probe.js';
import {
  AutoProbeQuotaSyncTracker,
  QuotaRateLimitTracker,
  withAutoProbeSyncOptions,
} from '../src/engine/oar/runner-accounts/quota-refresh-policy.js';
import {
  defaultRunnerAccountRuntime,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredVendorState,
} from '../src/engine/oar/runner-accounts/types.js';
import { RunnerAccountsManager } from '../src/engine/oar/runner-accounts.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isoInstant(ms: number) {
  const parsed = utcInstantFromDate(new Date(ms));
  if (parsed === null) throw new Error(`invalid instant ${ms}`);
  return parsed;
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('usage probe outcome isolation and lifecycle cleanup (#9089)', () => {
  test('listModels timeout or error does not overwrite accountUsage reauth_required or unsupported quotaSync.lastError', async () => {
    const now = Date.UTC(2026, 4, 1, 12, 0, 0);
    let usageSnapshot: AccountUsageSnapshot = {
      kind: 'reauth_required',
      reason: 'credentials_missing',
    };
    let listModelsError: Error = new Error('listModels request timed out');
    const home = makeTempDir('cairn-usage-iso-');
    const manager = new RunnerAccountsManager({
      home,
      now: () => now,
      probeTimeoutMs: 2_000,
      usageProbeTimeoutMs: 2_000,
      runtimes: {
        claude: {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/claude',
            version: '2.0.0',
          }),
          authStatus: async () => ({
            kind: 'logged_in',
            source: 'mock',
            account: { email: 'alice@example.com', plan: 'pro' },
          }),
          accountUsage: async () => usageSnapshot,
          listModels: async () => {
            throw listModelsError;
          },
        },
      },
    });

    const acct = manager.ensureAccount('claude', 'acct-1', 'Claude Primary');
    const snap1 = await manager.snapshot({ forceRefresh: true, vendors: ['claude'] });
    expect(snap1.claude?.accounts.find((a) => a.id === acct.id)?.quotaSync?.lastError).toBe('auth');

    usageSnapshot = { kind: 'unsupported', reason: 'quota_unavailable' };
    listModelsError = new Error('spawn EACCES');
    const snap2 = await manager.snapshot({ forceRefresh: true, vendors: ['claude'] });
    expect(snap2.claude?.accounts.find((a) => a.id === acct.id)?.quotaSync?.lastError).toBe(
      'unsupported',
    );
  });

  test('signing out clears stale auto-probe quotaSync error instead of keeping it on a signed-out account', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    let now = Date.UTC(2026, 4, 1, 12, 0, 0);
    vi.setSystemTime(now);
    let signedIn = true;
    const home = makeTempDir('cairn-usage-signout-');
    const manager = new RunnerAccountsManager({
      home,
      now: () => now,
      probeTimeoutMs: 2_000,
      usageProbeTimeoutMs: 2_000,
      runtimes: {
        claude: {
          installation: async () => ({
            kind: 'available',
            via: 'executable',
            command: '/usr/local/bin/claude',
            version: '2.0.0',
          }),
          authStatus: async () =>
            signedIn
              ? {
                  kind: 'logged_in',
                  source: 'mock',
                  account: { email: 'alice@example.com', plan: 'pro' },
                }
              : { kind: 'logged_out', source: 'mock' },
          accountUsage: async () =>
            signedIn
              ? {
                  kind: 'unavailable',
                  reason: 'access_token_expired',
                  detail: 'HTTP 429 Too Many Requests',
                }
              : {
                  kind: 'reauth_required',
                  reason: 'credentials_missing',
                },
        },
      },
    });

    const acct = manager.ensureAccount('claude', 'acct-1', 'Claude Primary');
    const snap1 = await manager.snapshot({ forceRefresh: true, vendors: ['claude'] });
    const e1 = snap1.claude?.accounts.find((a) => a.id === acct.id);
    expect(e1?.state).toBe('signed-in');
    expect(e1?.quotaSync?.lastError).toBe('rate_limited');

    signedIn = false;
    now += 10_000;
    vi.setSystemTime(now);
    const snap2 = await manager.snapshot({ forceRefresh: true, vendors: ['claude'] });
    const e2 = snap2.claude?.accounts.find((a) => a.id === acct.id);
    expect(e2?.state).toBe('signed-out');
    expect(e2?.quotaSync).toBeUndefined();
  });

  test('host identity switch clears prior account 429 backoff and stale quotaSync error', async () => {
    let now = Date.UTC(2026, 4, 1, 12, 0, 0);
    let email = 'alice@example.com';
    const rateLimitTracker = new QuotaRateLimitTracker();
    const autoProbeSync = new AutoProbeQuotaSyncTracker();
    const meta = {
      id: 'acct_host',
      label: 'alice@example.com',
      createdAt: now,
      system: true as const,
      paused: false,
      lastIdentity: 'alice@example.com',
    };
    const claudeVendorState: StoredVendorState = {
      activeAccountId: 'acct_host',
      order: ['acct_host'],
      accounts: { acct_host: meta },
    };
    const vendors = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((vendor) => [
        vendor,
        vendor === 'claude'
          ? claudeVendorState
          : { activeAccountId: null, order: [], accounts: {} },
      ]),
    ) as Record<RunnerAccountVendor, StoredVendorState>;
    const claudeMockRuntime: RunnerAccountRuntime = {
      ...claudeRuntime,
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: '/usr/local/bin/claude',
        version: '2.0.0',
      }),
      authStatus: async () => ({
        kind: 'logged_in',
        source: 'mock',
        account: { email, plan: 'pro' },
      }),
      accountUsage: async () =>
        email === 'alice@example.com'
          ? {
              kind: 'unavailable',
              reason: 'access_token_expired',
              detail: 'HTTP 429 Too Many Requests',
            }
          : {
              kind: 'available',
              plan: 'pro',
              rateLimited: false,
              windows: [
                {
                  id: '5h',
                  label: '5-hour',
                  usedRatio: 0.1,
                  scope: { kind: 'account' },
                  resetsAt: isoInstant(now + 3_600_000),
                },
              ],
            },
    };
    const runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((vendor) => [
        vendor,
        vendor === 'claude' ? claudeMockRuntime : defaultRunnerAccountRuntime(vendor),
      ]),
    ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
    const ctx: ProbeAccountContext = {
      runtimes,
      disableHostProbes: false,
      probeTimeoutMs: 2_000,
      usageProbeTimeoutMs: 2_000,
      now: () => now,
      log: undefined,
      probeOpencodeAuth: async () => ({ kind: 'logged_out' }),
      vendors,
      accountGenerations: new Map(),
      lastProbedStates: new Map(),
      lastLoggedStates: new Map(),
      lastProbedUsage: new Map(),
      lastProbedModels: new Map(),
      rateLimitTracker,
      autoProbeSync,
      antigravityPlanCache: new Map(),
      accountCliEnv: () => ({}),
      saveState: () => {},
    };

    const e1 = await probeRunnerAccount(
      ctx,
      'claude',
      meta,
      undefined,
      undefined,
      withAutoProbeSyncOptions('claude', 'acct_host', autoProbeSync, () => now, {
        forceRefresh: true,
      }),
    );
    expect(e1.identity).toBe('alice@example.com');
    expect(rateLimitTracker.blockedUntil('claude:acct_host')).toBeGreaterThan(now);
    expect(
      autoProbeSync.getQuotaSync(
        'claude:acct_host',
        now,
        rateLimitTracker.blockedUntil('claude:acct_host'),
      )?.lastError,
    ).toBe('rate_limited');

    email = 'bob@example.com';
    now += 10_000;
    const e2 = await probeRunnerAccount(
      ctx,
      'claude',
      vendors.claude.accounts.acct_host!,
      undefined,
      {
        kind: 'logged_in',
        source: 'mock',
        account: { email: 'bob@example.com', plan: 'pro' },
      },
      withAutoProbeSyncOptions('claude', 'acct_host', autoProbeSync, () => now, {
        forceRefresh: false,
      }),
    );
    expect(e2.identity).toBe('bob@example.com');
    expect(rateLimitTracker.blockedUntil('claude:acct_host')).toBeUndefined();
    expect(
      autoProbeSync.getQuotaSync(
        'claude:acct_host',
        now,
        rateLimitTracker.blockedUntil('claude:acct_host'),
      ),
    ).toBeUndefined();
  });
});
