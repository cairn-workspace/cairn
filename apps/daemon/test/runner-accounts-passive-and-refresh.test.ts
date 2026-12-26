import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AccountUsageReadOptions,
  AccountUsageSnapshot,
  AvailableInstallation,
  UtcInstant,
} from '@botiverse/oar';
import { utcInstantFromDate } from '@botiverse/oar';
import type { ObservedAccountQuota } from '@cairn/oar-runtime';
import type { MachineCapabilities } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createCachedAccountProber } from '../src/machine-oar-runner/capabilities.js';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function isoInstant(ms: number): UtcInstant {
  const parsed = utcInstantFromDate(new Date(ms));
  if (parsed === null) throw new Error(`invalid instant ${ms}`);
  return parsed;
}

function unavailableRuntime(): RunnerAccountRuntime {
  return { installation: async () => ({ kind: 'not_found' }) };
}

function makeVendorRuntime(input: {
  readonly accountUsage: (
    installation: AvailableInstallation,
    options?: AccountUsageReadOptions,
  ) => Promise<AccountUsageSnapshot>;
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
      account: { email: 'user@example.com', plan: 'max' },
    }),
    accountUsage: input.accountUsage,
    listModels: async () => ({ kind: 'ok', models: [{ id: 'mock-model', label: 'Mock' }] }),
  };
}

function createSeededManager(options: {
  vendor: 'claude' | 'codex' | 'antigravity';
  clock: () => number;
  accountUsage: (
    installation: AvailableInstallation,
    opts?: AccountUsageReadOptions,
  ) => Promise<AccountUsageSnapshot>;
}) {
  const home = makeTempDir(`cairn-pqr-${options.vendor}-`);
  const manager = new RunnerAccountsManager({
    home,
    now: options.clock,
    runtimes: {
      claude: unavailableRuntime(),
      codex: unavailableRuntime(),
      antigravity: unavailableRuntime(),
      opencode: unavailableRuntime(),
      devin: unavailableRuntime(),
      doubao: unavailableRuntime(),
      kimi: unavailableRuntime(),
      qwen: unavailableRuntime(),
      qoder: unavailableRuntime(),
      codebuddy: unavailableRuntime(),
      [options.vendor]: makeVendorRuntime({ accountUsage: options.accountUsage }),
    },
  });
  const account = manager.ensureAccount(options.vendor, 'acct-1', 'Test Account');
  return { home, manager, accountId: account.id };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('passive quota observation', () => {
  test('observeUsage merges live windows, preserves model-scoped windows, and never triggers watch/markDirty or CLI probes', async () => {
    let clock = 1_800_000_000_000;
    const usageFn = vi.fn(
      async (): Promise<AccountUsageSnapshot> => ({
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'five_hour',
            label: 'Current session',
            usedRatio: 0.1,
            durationMs: 5 * 3_600_000,
            scope: { kind: 'account' },
            resetsAt: isoInstant(clock + 4 * 3_600_000),
          },
          {
            id: 'seven_day_opus',
            label: 'Current week (Opus)',
            usedRatio: 0.25,
            durationMs: 7 * 24 * 3_600_000,
            scope: { kind: 'model', name: 'Opus' },
            resetsAt: isoInstant(clock + 6 * 24 * 3_600_000),
          },
        ],
      }),
    );

    const { manager } = createSeededManager({
      vendor: 'claude',
      clock: () => clock,
      accountUsage: usageFn,
    });
    const initial = await manager.snapshot({ forceRefresh: true });
    const acctId = initial.claude?.accounts[0]?.id;
    expect(acctId).toBeDefined();
    expect(usageFn).toHaveBeenCalledTimes(1);

    const dirtyWatch = vi.fn();
    const observedWatch = vi.fn();
    manager.watch(dirtyWatch);
    manager.watchObserved(observedWatch);

    clock += 60_000;
    const liveUpdate: ObservedAccountQuota = {
      vendor: 'claude',
      rateLimited: true,
      windows: [
        {
          id: 'five_hour',
          name: 'five_hour',
          durationMs: 5 * 3_600_000,
          scope: { kind: 'account' },
          usedPercent: 100,
          resetsAt: new Date(clock + 3_600_000).toISOString(),
        },
      ],
    };

    const changed = manager.observeUsage('claude', acctId, liveUpdate);
    expect(changed).toBe(true);
    expect(dirtyWatch).not.toHaveBeenCalled();
    expect(observedWatch).toHaveBeenCalledTimes(1);
    expect(usageFn).toHaveBeenCalledTimes(1);

    const cached = manager.cachedSnapshot();
    const entry = cached?.claude?.accounts.find((a) => a.id === acctId);
    expect(entry?.state).toBe('limited');
    expect(entry?.usage?.windows.map((w) => [w.id, w.usedPercent])).toEqual(
      expect.arrayContaining([
        ['five_hour', 100],
        ['seven_day_opus', 25],
      ]),
    );

    // Repeating identical observation does not fire another observed notification.
    expect(manager.observeUsage('claude', acctId, liveUpdate)).toBe(false);
    expect(observedWatch).toHaveBeenCalledTimes(1);
  });

  test('in-flight active probe does not clobber fresher live observation', async () => {
    let clock = 1_800_000_000_000;
    let resolveUsage!: (snap: AccountUsageSnapshot) => void;
    let calls = 0;
    const usageFn = vi.fn(() => {
      calls += 1;
      if (calls === 1) {
        return Promise.resolve<AccountUsageSnapshot>({
          kind: 'available',
          rateLimited: false,
          windows: [
            {
              id: 'five_hour',
              label: 'Current session',
              usedRatio: 0.05,
              durationMs: 5 * 3_600_000,
              scope: { kind: 'account' },
            },
          ],
        });
      }
      return new Promise<AccountUsageSnapshot>((resolve) => {
        resolveUsage = resolve;
      });
    });

    const { manager } = createSeededManager({
      vendor: 'claude',
      clock: () => clock,
      accountUsage: usageFn,
    });
    const first = await manager.snapshot({ forceRefresh: true });
    const acctId = first.claude?.accounts[0]?.id;
    expect(acctId).toBeDefined();
    if (acctId === undefined) throw new Error('expected seeded claude account');

    clock += 10_000;
    const inflight = manager.snapshot({ forceRefresh: true });
    await vi.waitFor(() => expect(usageFn).toHaveBeenCalledTimes(2));

    clock += 5_000;
    manager.observeUsage('claude', acctId, {
      vendor: 'claude',
      rateLimited: false,
      windows: [
        {
          id: 'five_hour',
          name: 'five_hour',
          durationMs: 5 * 3_600_000,
          scope: { kind: 'account' },
          usedPercent: 65,
        },
      ],
    });

    clock += 5_000;
    resolveUsage({
      kind: 'available',
      rateLimited: false,
      windows: [
        {
          id: 'five_hour',
          label: 'Current session',
          usedRatio: 0.1,
          durationMs: 5 * 3_600_000,
          scope: { kind: 'account' },
        },
        {
          id: 'seven_day_opus',
          label: 'Current week (Opus)',
          usedRatio: 0.2,
          durationMs: 7 * 24 * 3_600_000,
          scope: { kind: 'model', name: 'Opus' },
        },
      ],
    });

    const after = await inflight;
    const entry = after.claude?.accounts.find((a) => a.id === acctId);
    expect(entry?.usage?.windows.find((w) => w.id === 'five_hour')?.usedPercent).toBe(65);
    expect(entry?.usage?.windows.find((w) => w.id === 'seven_day_opus')?.usedPercent).toBe(20);
  });

  test('CachedAccountProber.syncObserved publishes updated cachedSnapshot without spawning snapshot() and tightens exhausted reset schedule', async () => {
    let clock = 1_000_000;
    let cached: MachineCapabilities['accounts'] = {
      claude: {
        activeAccountId: 'a1',
        accounts: [
          {
            id: 'a1',
            label: 'a1',
            state: 'signed-in',
            paused: false,
            usage: {
              updatedAt: clock,
              windows: [{ id: 'five_hour', name: 'five_hour', usedPercent: 20 }],
            },
          },
        ],
      },
    };
    const snapshot = vi.fn(async (opts?: { forceRefresh?: boolean }) => {
      void opts;
      return cached;
    });

    const prober = createCachedAccountProber({
      snapshot,
      cachedSnapshot: () => cached,
      withGrace: async (p) => await p,
      now: () => clock,
    });

    expect(await prober.probe()).toEqual(cached);
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenLastCalledWith({ forceRefresh: true });

    cached = {
      claude: {
        activeAccountId: 'a1',
        accounts: [
          {
            id: 'a1',
            label: 'a1',
            state: 'limited',
            paused: false,
            usage: {
              updatedAt: clock,
              windows: [
                {
                  id: 'five_hour',
                  name: 'five_hour',
                  usedPercent: 100,
                  resetsAt: new Date(clock + 60_000).toISOString(),
                },
              ],
            },
          },
        ],
      },
    };
    prober.syncObserved?.();
    expect(await prober.probe()).toEqual(cached);
    expect(snapshot).toHaveBeenCalledTimes(1);

    clock += 95_000;
    await prober.probe();
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(snapshot).toHaveBeenLastCalledWith({ forceRefresh: false });
  });
});

describe('per-vendor automatic refresh TTL and 429 ladder backoff', () => {
  test('claude skips automatic usage probe for 15m, codex for 5m, and manual forceRefresh always probes', async () => {
    let clock = 1_800_000_000_000;
    const claudeUsage = vi.fn(
      async (): Promise<AccountUsageSnapshot> => ({
        kind: 'available',
        rateLimited: false,
        windows: [
          { id: 'five_hour', label: 'five_hour', usedRatio: 0.3, scope: { kind: 'account' } },
        ],
      }),
    );
    const claude = createSeededManager({
      vendor: 'claude',
      clock: () => clock,
      accountUsage: claudeUsage,
    });

    await claude.manager.snapshot({ forceRefresh: false });
    expect(claudeUsage).toHaveBeenCalledTimes(1);

    clock += 5 * 60_000;
    await claude.manager.snapshot({ forceRefresh: false });
    expect(claudeUsage).toHaveBeenCalledTimes(1);

    clock += 9 * 60_000;
    await claude.manager.snapshot({ forceRefresh: false });
    expect(claudeUsage).toHaveBeenCalledTimes(1);

    // Explicit manual refresh bypasses TTL.
    await claude.manager.snapshot({ forceRefresh: true });
    expect(claudeUsage).toHaveBeenCalledTimes(2);

    // 15m after the manual probe triggers automatic refresh again.
    clock += 15 * 60_000;
    await claude.manager.snapshot({ forceRefresh: false });
    expect(claudeUsage).toHaveBeenCalledTimes(3);

    const codexUsage = vi.fn(
      async (): Promise<AccountUsageSnapshot> => ({
        kind: 'available',
        rateLimited: false,
        windows: [
          { id: 'codex:primary', label: 'Codex', usedRatio: 0.2, scope: { kind: 'account' } },
        ],
      }),
    );
    const codex = createSeededManager({
      vendor: 'codex',
      clock: () => clock,
      accountUsage: codexUsage,
    });
    await codex.manager.snapshot({ forceRefresh: false });
    expect(codexUsage).toHaveBeenCalledTimes(1);
    clock += 4 * 60_000;
    await codex.manager.snapshot({ forceRefresh: false });
    expect(codexUsage).toHaveBeenCalledTimes(1);
    clock += 60_000;
    await codex.manager.snapshot({ forceRefresh: false });
    expect(codexUsage).toHaveBeenCalledTimes(2);
  });

  test('antigravity probes initially, skips for 60m, re-probes on exhausted window reset, and re-probes at 60m', async () => {
    let clock = 1_800_000_000_000;
    let resetsAtMs = clock + 10 * 60_000;
    let exhausted = false;
    const usageFn = vi.fn(
      async (): Promise<AccountUsageSnapshot> => ({
        kind: 'available',
        rateLimited: exhausted,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini 5h',
            usedRatio: exhausted ? 1 : 0.2,
            scope: { kind: 'account' },
            resetsAt: isoInstant(resetsAtMs),
          },
        ],
      }),
    );

    const { manager } = createSeededManager({
      vendor: 'antigravity',
      clock: () => clock,
      accountUsage: usageFn,
    });
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(1);

    clock += 30 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(1);

    clock += 30 * 60_000;
    exhausted = true;
    resetsAtMs = clock + 10 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(2);

    // Within 60m and before reset settles: skip.
    clock += 5 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(2);

    // After exhausted window reset + 30s settle: re-probe immediately.
    clock += 6 * 60_000;
    exhausted = false;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(3);
  });

  test('429 ladder backoff retains cached usage, respects Retry-After, decays by 1 on success, and manual refresh bypasses it', async () => {
    let clock = 1_800_000_000_000;
    let mode: 'ok' | '429' | '429-retry-after' = 'ok';
    const usageFn = vi.fn(async (): Promise<AccountUsageSnapshot> => {
      if (mode === '429') {
        throw new Error('HTTP 429 Too Many Requests: rate limit exceeded');
      }
      if (mode === '429-retry-after') {
        const err = new Error('HTTP 429 rate limited') as Error & { retryAfterMs?: number };
        err.retryAfterMs = 20 * 60_000;
        throw err;
      }
      return {
        kind: 'available',
        rateLimited: false,
        windows: [
          { id: 'codex:primary', label: 'Codex', usedRatio: 0.4, scope: { kind: 'account' } },
        ],
      };
    });

    const { manager } = createSeededManager({
      vendor: 'codex',
      clock: () => clock,
      accountUsage: usageFn,
    });

    await manager.snapshot({ forceRefresh: true });
    expect(usageFn).toHaveBeenCalledTimes(1);

    // Strike 1: 5m (+ up to 20%/2m jitter -> bounded <= 6m)
    mode = '429';
    clock += 5 * 60_000;
    const afterStrike1 = await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(2);
    expect(afterStrike1.codex?.accounts[0]?.usage?.windows[0]?.usedPercent).toBe(40);

    clock += 4 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(2);

    // Strike 2: after 6m+ jitter window passes, hits 429 again -> 15m (+ <= 2m jitter)
    clock += 3 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(3);

    clock += 14 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(3);

    // Retry-After longer than base ladder is honored.
    mode = '429-retry-after';
    clock += 4 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(4);

    clock += 19 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(4);

    // Manual refresh bypasses backoff and succeeds (decays strikes by 1).
    mode = 'ok';
    const recovered = await manager.snapshot({ forceRefresh: true });
    expect(usageFn).toHaveBeenCalledTimes(5);
    expect(recovered.codex?.accounts[0]?.usage?.windows[0]?.usedPercent).toBe(40);
  });
});
