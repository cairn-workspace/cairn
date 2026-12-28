import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AccountUsageReadOptions,
  AccountUsageSnapshot,
  AvailableInstallation,
} from '@botiverse/oar';
import { utcInstantFromDate } from '@botiverse/oar';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  shouldProbeAccountUsage,
  vendorQuotaRefreshMode,
} from '../src/runtime/oar/runner-accounts/quota-refresh-policy.js';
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

function isoInstant(ms: number) {
  const parsed = utcInstantFromDate(new Date(ms));
  if (parsed === null) throw new Error(`invalid instant ${ms}`);
  return parsed;
}

function unavailableRuntime(): RunnerAccountRuntime {
  return { installation: async () => ({ kind: 'not_found' }) };
}

function createTwoAccountAntigravityManager(options: {
  readonly clock: () => number;
  readonly usageProbeTimeoutMs?: number;
  readonly accountUsage: (
    installation: AvailableInstallation,
    opts?: AccountUsageReadOptions,
  ) => Promise<AccountUsageSnapshot>;
}) {
  const home = makeTempDir('cairn-agy-manual-');
  const manager = new RunnerAccountsManager({
    home,
    now: options.clock,
    ...(options.usageProbeTimeoutMs !== undefined
      ? { usageProbeTimeoutMs: options.usageProbeTimeoutMs }
      : {}),
    runtimes: {
      claude: unavailableRuntime(),
      codex: unavailableRuntime(),
      antigravity: {
        installation: async () => ({
          kind: 'available',
          via: 'executable',
          command: '/usr/local/bin/agy',
          version: '1.0.0',
        }),
        authStatus: async (_inst, opts) => {
          const homeDir = opts?.env?.HOME ?? '';
          const email = homeDir.includes('acct-2') ? 'second@example.com' : 'first@example.com';
          return {
            kind: 'logged_in',
            source: 'mock',
            account: { email, plan: 'pro' },
          };
        },
        accountUsage: options.accountUsage,
        listModels: async () => ({ kind: 'ok', models: [{ id: 'gemini-3-pro', label: 'Gemini' }] }),
      },
      opencode: unavailableRuntime(),
      devin: unavailableRuntime(),
      doubao: unavailableRuntime(),
      kimi: unavailableRuntime(),
      qwen: unavailableRuntime(),
      qoder: unavailableRuntime(),
      codebuddy: unavailableRuntime(),
    },
  });
  const first = manager.ensureAccount('antigravity', 'acct-1', 'First');
  const second = manager.ensureAccount('antigravity', 'acct-2', 'Second');
  return { manager, firstId: first.id, secondId: second.id };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Antigravity Paseo manual quota refresh policy', () => {
  test('antigravity defaults to manual refresh mode while claude and codex stay auto', () => {
    expect(vendorQuotaRefreshMode('antigravity')).toBe('manual');
    expect(vendorQuotaRefreshMode('claude')).toBe('auto');
    expect(vendorQuotaRefreshMode('codex')).toBe('auto');

    const nowMs = 1_800_000_000_000;
    expect(
      shouldProbeAccountUsage({
        vendor: 'antigravity',
        forceRefresh: false,
        nowMs,
        lastActiveProbeAt: undefined,
        cachedUsage: undefined,
        rateLimitBlockedUntil: undefined,
      }),
    ).toBe(false);

    expect(
      shouldProbeAccountUsage({
        vendor: 'antigravity',
        forceRefresh: false,
        nowMs: nowMs + 120 * 60_000,
        lastActiveProbeAt: nowMs,
        cachedUsage: {
          updatedAt: nowMs,
          windows: [
            {
              id: 'gemini-5h',
              name: 'gemini-5h',
              usedPercent: 100,
              resetsAt: new Date(nowMs + 60_000).toISOString(),
            },
          ],
        },
        rateLimitBlockedUntil: undefined,
      }),
    ).toBe(false);

    expect(
      shouldProbeAccountUsage({
        vendor: 'antigravity',
        forceRefresh: true,
        nowMs,
        lastActiveProbeAt: nowMs,
        cachedUsage: undefined,
        rateLimitBlockedUntil: nowMs + 60_000,
      }),
    ).toBe(false);

    expect(
      shouldProbeAccountUsage({
        vendor: 'antigravity',
        forceRefresh: true,
        manualRefresh: true,
        nowMs,
        lastActiveProbeAt: nowMs,
        cachedUsage: undefined,
        rateLimitBlockedUntil: nowMs + 60_000,
      }),
    ).toBe(true);
  });

  test('background snapshot skips antigravity usage probes while passive observeUsage still updates cache', async () => {
    let clock = 1_800_000_000_000;
    const usageFn = vi.fn(
      async (): Promise<AccountUsageSnapshot> => ({
        kind: 'available',
        rateLimited: false,
        windows: [{ id: 'gemini-5h', label: 'Gemini', usedRatio: 0.2, scope: { kind: 'account' } }],
      }),
    );

    const { manager, firstId } = createTwoAccountAntigravityManager({
      clock: () => clock,
      accountUsage: usageFn,
    });

    const initial = await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(0);
    expect(initial.antigravity?.accounts.find((a) => a.id === firstId)?.usage).toBeUndefined();

    clock += 90 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(0);

    await manager.snapshot({ forceRefresh: true });
    expect(usageFn).toHaveBeenCalledTimes(0);
    expect(
      manager.cachedSnapshot()?.antigravity?.accounts.find((a) => a.id === firstId)?.usage,
    ).toBeUndefined();
    expect(usageFn).toHaveBeenCalledTimes(0);
  });

  test('refreshAccountQuota targets only the requested account and deduplicates concurrent in-flight spawns', async () => {
    const clock = 1_800_000_000_000;
    const seenHomes: string[] = [];
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const usageFn = vi.fn(async (_inst: AvailableInstallation, opts?: AccountUsageReadOptions) => {
      seenHomes.push(opts?.env?.HOME ?? '');
      await gate;
      return {
        kind: 'available' as const,
        rateLimited: false,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini 5h',
            usedRatio: 0.35,
            scope: { kind: 'account' as const },
            resetsAt: isoInstant(clock + 3_600_000),
          },
        ],
      };
    });

    const { manager, firstId, secondId } = createTwoAccountAntigravityManager({
      clock: () => clock,
      accountUsage: usageFn,
    });

    await manager.snapshot({ forceRefresh: false });
    expect(usageFn).toHaveBeenCalledTimes(0);

    const p1 = manager.refreshAccountQuota('antigravity', firstId);
    const p2 = manager.refreshAccountQuota('antigravity', firstId);

    await vi.waitFor(() => expect(usageFn).toHaveBeenCalledTimes(1));
    releaseFirst();

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(usageFn).toHaveBeenCalledTimes(1);
    expect(seenHomes.every((h) => h.includes(firstId) && !h.includes(secondId))).toBe(true);
    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    expect(r1.usage?.windows[0]?.usedPercent).toBe(35);

    const snap = manager.cachedSnapshot();
    expect(
      snap?.antigravity?.accounts.find((a) => a.id === firstId)?.usage?.windows[0]?.usedPercent,
    ).toBe(35);
    expect(snap?.antigravity?.accounts.find((a) => a.id === secondId)?.usage).toBeUndefined();
  });

  test('refreshAccountQuota retains cached windows and reports errorCode on 429 and timeout', async () => {
    let clock = 1_800_000_000_000;
    let mode: 'ok' | '429' | 'timeout' = 'ok';
    const usageFn = vi.fn(async (): Promise<AccountUsageSnapshot> => {
      if (mode === '429') {
        throw new Error('HTTP 429 Too Many Requests: quota check rate limited');
      }
      if (mode === 'timeout') {
        return await new Promise<AccountUsageSnapshot>(() => {});
      }
      return {
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini 5h',
            usedRatio: 0.62,
            scope: { kind: 'account' },
            resetsAt: isoInstant(clock + 3_600_000),
          },
        ],
      };
    });

    const { manager, firstId } = createTwoAccountAntigravityManager({
      clock: () => clock,
      usageProbeTimeoutMs: 60,
      accountUsage: usageFn,
    });

    const seeded = await manager.refreshAccountQuota('antigravity', firstId);
    expect(seeded.ok).toBe(true);
    expect(seeded.usage?.windows[0]?.usedPercent).toBe(62);

    mode = '429';
    clock += 10_000;
    const rateLimited = await manager.refreshAccountQuota('antigravity', firstId);
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.errorCode).toBe('rate_limited');
    expect(rateLimited.retainedCache).toBe(true);
    expect(rateLimited.usage?.windows[0]?.usedPercent).toBe(62);
    expect(
      manager.cachedSnapshot()?.antigravity?.accounts.find((a) => a.id === firstId)?.usage
        ?.windows[0]?.usedPercent,
    ).toBe(62);

    mode = 'timeout';
    clock += 10_000;
    const timedOut = await manager.refreshAccountQuota('antigravity', firstId);
    expect(timedOut.ok).toBe(false);
    expect(timedOut.errorCode).toBe('timeout');
    expect(timedOut.retainedCache).toBe(true);
    expect(timedOut.usage?.windows[0]?.usedPercent).toBe(62);
    expect(
      manager.cachedSnapshot()?.antigravity?.accounts.find((a) => a.id === firstId)?.usage
        ?.windows[0]?.usedPercent,
    ).toBe(62);
  });
});
