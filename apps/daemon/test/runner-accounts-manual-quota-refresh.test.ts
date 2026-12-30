import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AccountUsageReadOptions,
  AccountUsageSnapshot,
  AvailableInstallation,
  RawEvent,
} from '@botiverse/oar';
import { utcInstantFromDate } from '@botiverse/oar';
import { extractObservedAccountQuota } from '@cairn/oar-runtime';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  shouldProbeAccountUsage,
  vendorQuotaRefreshMode,
} from '../src/engine/oar/runner-accounts/quota-refresh-policy.js';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/engine/oar/runner-accounts.js';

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
  test('passive Antigravity stream frames update cache, preserve sibling groups, resist stale manual probes, and trigger zero background polls', async () => {
    let clock = 1_800_000_000_000;
    let markProbeStarted!: () => void;
    const probeStarted = new Promise<void>((resolve) => {
      markProbeStarted = resolve;
    });
    let releaseProbe!: () => void;
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const usageFn = vi.fn(async (): Promise<AccountUsageSnapshot> => {
      markProbeStarted();
      await probeGate;
      return {
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini Models · Five Hour Limit',
            usedRatio: 0.15,
            scope: { kind: 'models', name: 'Gemini Models' },
            resetsAt: isoInstant(clock + 5 * 3_600_000),
          },
          {
            id: '3p-5h',
            label: 'Claude and GPT models · Five Hour Limit',
            usedRatio: 0.2,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            resetsAt: isoInstant(clock + 5 * 3_600_000),
          },
        ],
      };
    });

    const { manager, firstId } = createTwoAccountAntigravityManager({
      clock: () => clock,
      accountUsage: usageFn,
    });

    const dirtyCalls = vi.fn();
    const observedCalls = vi.fn();
    const unwatchDirty = manager.watch(dirtyCalls);
    const unwatchObserved = manager.watchObserved(observedCalls);

    const inFlight = manager.refreshAccountQuota('antigravity', firstId);
    await probeStarted;
    expect(usageFn).toHaveBeenCalledTimes(1);

    clock += 5_000;
    const frame = {
      sessionId: 'agy-live-1',
      agentPath: [],
      seq: 1,
      receivedAt: clock,
      kind: 'frame',
      body: {
        type: 'usage_update',
        native: {
          quota: {
            groups: [
              {
                name: 'Gemini Models',
                buckets: [
                  {
                    id: 'gemini-5h',
                    name: 'Five Hour Limit Remaining',
                    window: '5h',
                    remainingFraction: 0.25,
                    resetsAt: isoInstant(clock + 4 * 3_600_000),
                  },
                ],
              },
            ],
          },
        },
        events: [],
      },
    } as unknown as RawEvent;

    const observed = extractObservedAccountQuota('antigravity', frame);
    expect(observed).not.toBeNull();
    expect(manager.observeUsage('antigravity', firstId, observed!)).toBe(true);
    expect(dirtyCalls).toHaveBeenCalledTimes(0);
    expect(observedCalls).toHaveBeenCalledTimes(1);

    clock += 5_000;
    releaseProbe();
    const res = await inFlight;
    expect(res.ok).toBe(true);
    const windows =
      manager.cachedSnapshot()?.antigravity?.accounts.find((a) => a.id === firstId)?.usage
        ?.windows ?? [];
    expect(windows.find((w) => w.id === 'gemini-5h')?.usedPercent).toBe(75);
    expect(windows.find((w) => w.id === '3p-5h')?.usedPercent).toBe(20);

    clock += 5_000;
    const exhaustFrame = {
      sessionId: 'agy-live-1',
      agentPath: [],
      seq: 2,
      receivedAt: clock,
      kind: 'frame',
      body: {
        type: 'quota_update',
        native: {
          modelQuotas: [
            {
              model: 'claude-sonnet-5-5',
              window: '5h',
              remainingFraction: 0,
              resetsAt: isoInstant(clock + 3_600_000),
            },
          ],
        },
        events: [],
      },
    } as unknown as RawEvent;
    const exhausted = extractObservedAccountQuota('antigravity', exhaustFrame);
    expect(exhausted).not.toBeNull();
    expect(manager.observeUsage('antigravity', firstId, exhausted!)).toBe(true);
    const afterExhaust = manager
      .cachedSnapshot()
      ?.antigravity?.accounts.find((a) => a.id === firstId);
    expect(afterExhaust?.state).toBe('signed-in');
    expect(afterExhaust?.usage?.windows.find((w) => w.id === '3p-5h')?.usedPercent).toBe(100);
    expect(afterExhaust?.usage?.windows.find((w) => w.id === 'gemini-5h')?.usedPercent).toBe(75);

    clock += 90 * 60_000;
    await manager.snapshot({ forceRefresh: false });
    await manager.snapshot({ forceRefresh: true });
    expect(usageFn).toHaveBeenCalledTimes(1);

    unwatchDirty();
    unwatchObserved();
  });

  test('preserves limited state when a failed 429 or timeout usage probe falls back to unexpired exhausted cache, and releases after resetsAt', async () => {
    let clock = 2_000_000_000_000;
    const resetsAt = isoInstant(clock + 2 * 3_600_000);
    let mode: 'exhausted' | '429' | 'timeout' = 'exhausted';
    const usageFn = vi.fn(async (): Promise<AccountUsageSnapshot> => {
      if (mode === '429') {
        const err = new Error('HTTP 429 Too Many Requests') as Error & {
          status: number;
          retryAfter: number;
        };
        err.status = 429;
        err.retryAfter = 120;
        throw err;
      }
      if (mode === 'timeout') {
        return await new Promise<AccountUsageSnapshot>(() => {});
      }
      return {
        kind: 'available',
        rateLimited: true,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini 5h',
            usedRatio: 1,
            scope: { kind: 'account' },
            resetsAt,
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
    expect(
      manager.cachedSnapshot()?.antigravity?.accounts.find((a) => a.id === firstId)?.state,
    ).toBe('limited');

    mode = '429';
    clock += 60_000;
    const after429 = await manager.refreshAccountQuota('antigravity', firstId);
    expect(after429.ok).toBe(false);
    expect(after429.errorCode).toBe('rate_limited');
    expect(after429.retainedCache).toBe(true);
    expect(
      manager.cachedSnapshot()?.antigravity?.accounts.find((a) => a.id === firstId)?.state,
    ).toBe('limited');

    mode = 'timeout';
    clock += 60_000;
    const afterTimeout = await manager.refreshAccountQuota('antigravity', firstId);
    expect(afterTimeout.ok).toBe(false);
    expect(afterTimeout.errorCode).toBe('timeout');
    expect(
      manager.cachedSnapshot()?.antigravity?.accounts.find((a) => a.id === firstId)?.state,
    ).toBe('limited');

    clock += 3 * 3_600_000;
    const afterResetElapsed = await manager.refreshAccountQuota('antigravity', firstId);
    expect(afterResetElapsed.ok).toBe(false);
    expect(
      manager.cachedSnapshot()?.antigravity?.accounts.find((a) => a.id === firstId)?.state,
    ).toBe('signed-in');
  });

  test('refreshAccountQuota classifies thrown non-timeout errors as probe_failed with original detail instead of timeout', async () => {
    let clock = 1_800_000_000_000;
    let mode: 'ok' | 'network' | 'http500' = 'ok';
    const usageFn = vi.fn(async (): Promise<AccountUsageSnapshot> => {
      if (mode === 'network') {
        throw new Error('connect ECONNREFUSED 127.0.0.1:443');
      }
      if (mode === 'http500') {
        throw new Error('HTTP 500 Internal Server Error');
      }
      return {
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini 5h',
            usedRatio: 0.4,
            scope: { kind: 'account' },
            resetsAt: isoInstant(clock + 3_600_000),
          },
        ],
      };
    });

    const { manager, firstId } = createTwoAccountAntigravityManager({
      clock: () => clock,
      usageProbeTimeoutMs: 500,
      accountUsage: usageFn,
    });

    const seeded = await manager.refreshAccountQuota('antigravity', firstId);
    expect(seeded.ok).toBe(true);

    mode = 'network';
    clock += 10_000;
    const networkFailure = await manager.refreshAccountQuota('antigravity', firstId);
    expect(networkFailure.ok).toBe(false);
    expect(networkFailure.errorCode).toBe('probe_failed');
    expect(networkFailure.detail).toContain('ECONNREFUSED');
    expect(networkFailure.retainedCache).toBe(true);
    expect(networkFailure.usage?.windows[0]?.usedPercent).toBe(40);

    mode = 'http500';
    clock += 10_000;
    const serverFailure = await manager.refreshAccountQuota('antigravity', firstId);
    expect(serverFailure.ok).toBe(false);
    expect(serverFailure.errorCode).toBe('probe_failed');
    expect(serverFailure.detail).toContain('HTTP 500');
    expect(serverFailure.retainedCache).toBe(true);
  });

  test('refreshAccountQuota surfaces resolved 429 rate_limited and structured reauth_required/unsupported reasons', async () => {
    let clock = 1_800_000_000_000;
    let mode: 'ok' | 'resolved-429' | 'reauth-missing' | 'unsupported' = 'ok';
    const usageFn = vi.fn(async (): Promise<AccountUsageSnapshot> => {
      if (mode === 'resolved-429') {
        return Object.assign(
          { kind: 'unsupported' as const, reason: 'quota_unavailable' as const },
          {
            status: 429,
            headers: new Headers({ 'retry-after': '120' }),
            message: 'HTTP 429 Too Many Requests',
          },
        );
      }
      if (mode === 'reauth-missing') {
        return { kind: 'reauth_required', reason: 'credentials_missing' };
      }
      if (mode === 'unsupported') {
        return { kind: 'unsupported', reason: 'quota_unavailable' };
      }
      return {
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini 5h',
            usedRatio: 0.25,
            scope: { kind: 'account' },
            resetsAt: isoInstant(clock + 3_600_000),
          },
        ],
      };
    });

    const { manager, firstId } = createTwoAccountAntigravityManager({
      clock: () => clock,
      usageProbeTimeoutMs: 500,
      accountUsage: usageFn,
    });

    const seeded = await manager.refreshAccountQuota('antigravity', firstId);
    expect(seeded.ok).toBe(true);

    mode = 'resolved-429';
    clock += 10_000;
    const rateLimited = await manager.refreshAccountQuota('antigravity', firstId);
    expect(rateLimited.ok).toBe(false);
    expect(rateLimited.errorCode).toBe('rate_limited');
    expect(rateLimited.retainedCache).toBe(true);

    mode = 'reauth-missing';
    clock += 10_000;
    const reauthMissing = await manager.refreshAccountQuota('antigravity', firstId);
    expect(reauthMissing.ok).toBe(false);
    expect(reauthMissing.errorCode).toBe('probe_failed');
    expect(reauthMissing.detail).toContain('credentials_missing');
    expect(reauthMissing.retainedCache).toBe(true);

    mode = 'unsupported';
    clock += 10_000;
    const unsupported = await manager.refreshAccountQuota('antigravity', firstId);
    expect(unsupported.ok).toBe(false);
    expect(unsupported.errorCode).toBe('probe_failed');
    expect(unsupported.detail).toContain('quota_unavailable');
  });
});
