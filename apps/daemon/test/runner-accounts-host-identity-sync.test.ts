import { describe, expect, test, vi } from 'vitest';
import {
  type ProbeAccountContext,
  probeRunnerAccount,
} from '../src/runtime/oar/runner-accounts/probe.js';
import { defaultVendorState } from '../src/runtime/oar/runner-accounts/storage.js';
import {
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredAccountMeta,
  type StoredVendorState,
} from '../src/runtime/oar/runner-accounts/types.js';

function createContext(
  vendor: RunnerAccountVendor,
  meta: StoredAccountMeta,
  runtime: RunnerAccountRuntime,
  nowMs: number,
) {
  const vendors = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v) => [v, defaultVendorState()]),
  ) as Record<RunnerAccountVendor, StoredVendorState>;
  vendors[vendor] = {
    activeAccountId: meta.id,
    order: [meta.id],
    accounts: { [meta.id]: meta },
  };
  const runtimes = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v) => [v, {} as RunnerAccountRuntime]),
  ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;
  runtimes[vendor] = runtime;
  const saveState = vi.fn();
  const ctx: ProbeAccountContext = {
    runtimes,
    disableHostProbes: false,
    probeTimeoutMs: 1_000,
    usageProbeTimeoutMs: 1_000,
    now: () => nowMs,
    log: undefined,
    probeOpencodeAuth: vi.fn(async () => ({ kind: 'logged_out' as const })),
    vendors,
    accountGenerations: new Map(),
    lastProbedStates: new Map(),
    lastLoggedStates: new Map(),
    lastProbedUsage: new Map(),
    antigravityPlanCache: new Map(),
    accountCliEnv: () => ({}),
    saveState,
  };
  return { ctx, saveState };
}

function makeRuntime(opts: {
  email: string;
  plan?: string;
  windows?: Array<{ name: string; usedPercent: number }>;
  listModels?: RunnerAccountRuntime['listModels'];
}): RunnerAccountRuntime {
  return {
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/mock-cli',
      version: '1.0.0',
    }),
    authStatus: async () => ({
      kind: 'logged_in',
      source: 'mock',
      account: {
        email: opts.email,
        ...(opts.plan !== undefined ? { plan: opts.plan } : {}),
      },
    }),
    ...(opts.windows !== undefined
      ? {
          accountUsage: async () => ({
            kind: 'available',
            rateLimited: false,
            email: opts.email,
            ...(opts.plan !== undefined ? { plan: opts.plan } : {}),
            windows: opts.windows,
          }),
        }
      : {}),
    ...(opts.listModels !== undefined ? { listModels: opts.listModels } : {}),
  } as RunnerAccountRuntime;
}

describe('runner-accounts host-login identity sync', () => {
  test('syncs label and clears stale usage, plan, holds, and suspension when a system account switches identity', async () => {
    const nowMs = 1_750_000_000_000;
    const oldUpdatedAt = nowMs - 60_000;
    const meta: StoredAccountMeta = {
      id: 'acct_host',
      label: 'first@example.com',
      paused: false,
      system: true,
      lastIdentity: 'first@example.com',
      lastPlan: 'Pro',
      limitedUntil: nowMs + 300_000,
      cooldownUntil: nowMs + 120_000,
      heldAt: oldUpdatedAt,
      groupHolds: {
        gemini: { limitedUntil: nowMs + 300_000, heldAt: oldUpdatedAt },
      },
      suspended: { appealUrl: 'https://antigravity.google.com/old-appeal' },
    };
    const runtime = makeRuntime({
      email: 'second@example.com',
      windows: [{ name: 'daily', usedPercent: 12 }],
    });
    const { ctx, saveState } = createContext('antigravity', meta, runtime, nowMs);
    const accountKey = 'antigravity:acct_host';
    ctx.lastProbedStates.set(accountKey, 'limited');
    ctx.lastProbedUsage.set(accountKey, {
      fingerprint: 'old-fp',
      usage: {
        windows: [{ name: 'daily', usedPercent: 99 }],
        updatedAt: oldUpdatedAt,
      },
    });
    ctx.antigravityPlanCache.set('acct_host:first@example.com', {
      plan: 'Pro',
      expiresAt: nowMs + 300_000,
    });

    const entry = await probeRunnerAccount(
      ctx,
      'antigravity',
      meta,
      {
        kind: 'available',
        via: 'executable',
        command: '',
        version: '1.0.0',
      },
      undefined,
      { manualRefresh: true },
    );

    expect(entry.state).toBe('signed-in');
    expect(entry.label).toBe('second@example.com');
    expect(entry.identity).toBe('second@example.com');
    expect(entry.plan).toBeUndefined();
    expect(entry.appealUrl).toBeUndefined();
    expect(entry.limitedUntil).toBeUndefined();
    expect(entry.cooldownUntil).toBeUndefined();
    expect(entry.heldAt).toBeUndefined();
    expect(entry.groupHolds).toBeUndefined();
    expect(entry.usage).toEqual({
      windows: [{ name: 'daily', usedPercent: 12 }],
      updatedAt: nowMs,
    });

    const persisted = ctx.vendors.antigravity.accounts.acct_host;
    expect(persisted).toMatchObject({
      id: 'acct_host',
      label: 'second@example.com',
      lastIdentity: 'second@example.com',
      system: true,
      paused: false,
    });
    expect(persisted?.lastPlan).toBeUndefined();
    expect(persisted?.limitedUntil).toBeUndefined();
    expect(persisted?.cooldownUntil).toBeUndefined();
    expect(persisted?.heldAt).toBeUndefined();
    expect(persisted?.groupHolds).toBeUndefined();
    expect(persisted?.suspended).toBeUndefined();
    expect(ctx.antigravityPlanCache.has('acct_host:first@example.com')).toBe(false);
    expect(saveState).toHaveBeenCalled();
  });

  test('does not reuse previous identity cached usage when new identity returns no usage windows', async () => {
    const nowMs = 1_750_000_000_000;
    const meta: StoredAccountMeta = {
      id: 'acct_host',
      label: 'first@example.com',
      paused: false,
      system: true,
      lastIdentity: 'first@example.com',
      lastPlan: 'Pro',
      limitedUntil: nowMs + 300_000,
    };
    const runtime = makeRuntime({ email: 'second@example.com' });
    const { ctx } = createContext('claude', meta, runtime, nowMs);
    ctx.lastProbedUsage.set('claude:acct_host', {
      fingerprint: 'old-fp',
      usage: {
        windows: [{ name: 'five_hour', usedPercent: 80 }],
        updatedAt: nowMs - 30_000,
      },
    });

    const entry = await probeRunnerAccount(ctx, 'claude', meta);

    expect(entry.state).toBe('signed-in');
    expect(entry.label).toBe('second@example.com');
    expect(entry.identity).toBe('second@example.com');
    expect(entry.plan).toBeUndefined();
    expect(entry.usage).toBeUndefined();
    expect(entry.limitedUntil).toBeUndefined();
    expect(ctx.lastProbedUsage.has('claude:acct_host')).toBe(false);
  });

  test('preserves custom nickname while updating lastIdentity and clearing stale state', async () => {
    const nowMs = 1_750_000_000_000;
    const runtime = makeRuntime({ email: 'second@example.com' });
    for (const label of ['Work Account', 'Personal']) {
      const meta: StoredAccountMeta = {
        id: 'acct_host',
        label,
        paused: false,
        system: true,
        lastIdentity: 'first@example.com',
        lastPlan: 'Max',
        limitedUntil: nowMs + 300_000,
        cooldownUntil: nowMs + 60_000,
        heldAt: nowMs - 10_000,
        groupHolds: {
          '3p': { limitedUntil: nowMs + 300_000, heldAt: nowMs - 10_000 },
        },
      };
      const { ctx } = createContext('claude', meta, runtime, nowMs);
      ctx.lastProbedUsage.set('claude:acct_host', {
        fingerprint: 'old-fp',
        usage: {
          windows: [{ name: 'five_hour', usedPercent: 70 }],
          updatedAt: nowMs - 10_000,
        },
      });

      const entry = await probeRunnerAccount(ctx, 'claude', meta);
      expect(entry.label).toBe(label);
      expect(entry.identity).toBe('second@example.com');
      expect(entry.plan).toBeUndefined();
      expect(entry.usage).toBeUndefined();
      expect(entry.limitedUntil).toBeUndefined();
      expect(entry.cooldownUntil).toBeUndefined();
      expect(entry.heldAt).toBeUndefined();
      expect(entry.groupHolds).toBeUndefined();
      expect(ctx.vendors.claude.accounts.acct_host?.lastIdentity).toBe('second@example.com');
      expect(ctx.vendors.claude.accounts.acct_host?.lastPlan).toBeUndefined();
      expect(ctx.lastProbedUsage.has('claude:acct_host')).toBe(false);
    }
  });

  test('self-heals already-drifted email, account-id, vendor-name, and id labels on system accounts', async () => {
    const nowMs = 1_750_000_000_000;
    const runtime = makeRuntime({ email: 'second@example.com' });
    const driftedLabels = [
      'first@example.com',
      'ID dc9a1fbd-8ea0-42bd-bcd0-80fa1b7b030d',
      'Claude',
      'acct_host',
    ];
    for (const label of driftedLabels) {
      const meta: StoredAccountMeta = {
        id: 'acct_host',
        label,
        paused: false,
        system: true,
        lastIdentity: 'second@example.com',
      };
      const { ctx, saveState } = createContext('claude', meta, runtime, nowMs);
      const entry = await probeRunnerAccount(ctx, 'claude', meta);
      expect(entry.label).toBe('second@example.com');
      expect(entry.identity).toBe('second@example.com');
      expect(ctx.vendors.claude.accounts.acct_host?.label).toBe('second@example.com');
      expect(saveState).toHaveBeenCalledTimes(1);
    }
  });

  test('keeps newly observed suspension for the new identity after clearing the old one', async () => {
    const nowMs = 1_750_000_000_000;
    const meta: StoredAccountMeta = {
      id: 'acct_host',
      label: 'first@example.com',
      paused: false,
      system: true,
      lastIdentity: 'first@example.com',
      suspended: { appealUrl: 'https://antigravity.google.com/old-appeal' },
    };
    const runtime = makeRuntime({
      email: 'second@example.com',
      listModels: async () => {
        throw new Error('TOS_VIOLATION https://antigravity.google.com/new-appeal');
      },
    });
    const { ctx } = createContext('antigravity', meta, runtime, nowMs);

    const entry = await probeRunnerAccount(ctx, 'antigravity', meta, {
      kind: 'available',
      via: 'executable',
      command: '',
      version: '1.0.0',
    });

    expect(entry.label).toBe('second@example.com');
    expect(entry.identity).toBe('second@example.com');
    expect(entry.state).toBe('suspended');
    expect(entry.appealUrl).toBe('https://antigravity.google.com/new-appeal');
    expect(ctx.vendors.antigravity.accounts.acct_host?.suspended).toEqual({
      appealUrl: 'https://antigravity.google.com/new-appeal',
    });
  });

  test('leaves label unchanged on non-system accounts when identity changes', async () => {
    const nowMs = 1_750_000_000_000;
    const meta: StoredAccountMeta = {
      id: 'acct_iso',
      label: 'first@example.com',
      paused: false,
      lastIdentity: 'first@example.com',
    };
    const runtime = makeRuntime({ email: 'second@example.com' });
    const { ctx } = createContext('claude', meta, runtime, nowMs);

    const entry = await probeRunnerAccount(ctx, 'claude', meta);
    expect(entry.label).toBe('first@example.com');
    expect(entry.identity).toBe('second@example.com');
  });
});
