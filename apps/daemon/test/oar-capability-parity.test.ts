import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createOarHarnessRegistry } from '@cairn/oar-runtime';
import {
  ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE,
  accountVendorReportsQuota,
  isAccountVendor,
} from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type HostLoginContext,
  probeVendorHostLogin,
  resolveVendorHostLogin,
} from '../src/runtime/oar/runner-accounts/host-login.js';
import { probeRunnerAccount } from '../src/runtime/oar/runner-accounts/probe.js';
import { defaultVendorState } from '../src/runtime/oar/runner-accounts/storage.js';
import {
  isRunnerAccountVendor,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredVendorState,
} from '../src/runtime/oar/runner-accounts/types.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createHostLoginCtx(
  runtimeOverride: Partial<Record<RunnerAccountVendor, RunnerAccountRuntime>>,
) {
  const home = mkdtempSync(join(tmpdir(), 'cairn-oar-parity-'));
  tempDirs.push(home);
  const vendors = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, defaultVendorState()]),
  ) as Record<RunnerAccountVendor, StoredVendorState>;
  const runtimes = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, runtimeOverride[vendor] ?? {}]),
  ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
  const notifyChange = vi.fn();
  const ctx: HostLoginContext = {
    home,
    disableHostProbes: false,
    platform: 'linux',
    probeTimeoutMs: 500,
    usageProbeTimeoutMs: 500,
    log: undefined,
    runtimes,
    probeOpencodeAuth: vi.fn(async () => ({ kind: 'logged_out' as const })),
    vendors,
    hostLogins: new Map(),
    hostLoginRetries: new Set(),
    hostLoginRetryAttempts: new Map(),
    hostLoginRetryExhausted: new Set(),
    hostLoginRetryTimers: new Map(),
    hostLoginSeenOut: new Set(),
    hostLoginLogged: new Map(),
    hostMigrated: new Set(),
    listVendorAccounts: () => [],
    setActive: vi.fn(() => true),
    resetAccountProbeCache: vi.fn(),
    probeAccount: vi.fn(),
    deduplicateVendorAccounts: (_vendor, entries) => entries,
    adoptAccountAsSystemLogin: vi.fn(),
    migrateCopiesToSystemLogin: vi.fn(async () => {}),
    probeHostLogin: vi.fn(async () => ({ loggedIn: false })),
    detectHostLogin: vi.fn(async () => null),
    hostLoginOf: (vendor, host) => resolveVendorHostLogin(ctx, vendor, host),
    saveState: vi.fn(),
    notifyChange,
  };
  return { ctx, notifyChange };
}

describe('OAR capability parity contract', () => {
  it('enables quota reporting for every AccountVendor whose OAR runtime exports accountUsage', () => {
    const registry = createOarHarnessRegistry();
    const checked: string[] = [];
    const mismatches: string[] = [];

    for (const id of registry.list()) {
      const runtime = registry.get(id);
      if (typeof runtime.accountUsage === 'function' && isAccountVendor(id)) {
        checked.push(id);
        if (!accountVendorReportsQuota(id) || ACCOUNT_VENDORS_WITHOUT_QUOTA_SOURCE.includes(id)) {
          mismatches.push(id);
        }
      }
    }

    expect(checked).toContain('minimax-code');
    expect(checked).toContain('kimi');
    expect(checked).toContain('grok');
    expect(checked).toContain('factory');
    expect(checked).toContain('codebuddy');
    expect(mismatches).toEqual([]);
  });

  it('returns unsupported cleanly without retrying for every runner vendor runtime lacking authStatus', async () => {
    vi.useFakeTimers();
    const registry = createOarHarnessRegistry();
    const checked: string[] = [];

    for (const id of registry.list()) {
      if (!isRunnerAccountVendor(id)) continue;
      if (id === 'devin' || id === 'opencode') continue;
      const runtime = registry.get(id);
      if (typeof runtime.authStatus === 'function') continue;
      checked.push(id);

      const { ctx, notifyChange } = createHostLoginCtx({
        [id]: {
          installation: async () => ({
            kind: 'available' as const,
            via: 'executable' as const,
            command: `/usr/local/bin/${id}`,
          }),
        },
      });
      const probed = await probeVendorHostLogin(ctx, id);
      expect(probed).toEqual({
        loggedIn: false,
        signedOut: true,
        reason: 'auth status unsupported',
      });
      expect(resolveVendorHostLogin(ctx, id, probed)).toBeNull();

      await vi.advanceTimersByTimeAsync(30 * 60_000);
      expect(notifyChange).not.toHaveBeenCalled();
    }

    expect(checked).toContain('minimax-code');
  });

  it('logs unsupported rather than timeout when probeRunnerAccount runs on a runtime without authStatus', async () => {
    const logs: string[] = [];
    const vendors = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, defaultVendorState()]),
    ) as Record<RunnerAccountVendor, StoredVendorState>;
    const runtimes = Object.fromEntries(
      RUNNER_ACCOUNT_VENDORS.map((vendor) => [vendor, {}]),
    ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
    const accountUsage = vi.fn(async () => ({
      kind: 'available' as const,
      plan: 'M Plan',
      rateLimited: false,
      windows: [{ id: 'interval', label: '5-hour limit', usedRatio: 0.25 }],
    }));
    runtimes['minimax-code'] = {
      installation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: '/usr/local/bin/mcode',
      }),
      accountUsage,
    };
    const meta = { id: 'acct-1', label: 'MiniMax', paused: false };
    vendors['minimax-code'] = {
      activeAccountId: 'acct-1',
      order: ['acct-1'],
      accounts: { 'acct-1': meta },
    };

    const entry = await probeRunnerAccount(
      {
        runtimes,
        disableHostProbes: false,
        probeTimeoutMs: 500,
        usageProbeTimeoutMs: 500,
        now: () => 1_700_000_000_000,
        log: (line) => logs.push(line),
        probeOpencodeAuth: vi.fn(async () => ({ kind: 'logged_out' as const })),
        vendors,
        accountGenerations: new Map(),
        lastProbedStates: new Map(),
        lastLoggedStates: new Map(),
        lastProbedUsage: new Map(),
        antigravityPlanCache: new Map(),
        accountCliEnv: () => ({}),
        saveState: vi.fn(),
      },
      'minimax-code',
      meta,
      { kind: 'available', via: 'executable', command: '/usr/local/bin/mcode' },
    );

    expect(accountUsage).toHaveBeenCalledTimes(1);
    expect(entry.plan).toBe('M Plan');
    expect(entry.usage?.windows[0]?.usedPercent).toBe(25);
    expect(logs.some((line) => line.includes('(unsupported)'))).toBe(true);
    expect(logs.some((line) => line.includes('(timeout)'))).toBe(false);
  });
});
