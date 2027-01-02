import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccountUsageSnapshot } from '@botiverse/oar';
import { utcInstantFromDate } from '@botiverse/oar';
import type { ObservedAccountQuota } from '@cairn/oar-runtime';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { vendorQuotaRefreshMode } from '../src/engine/oar/runner-accounts/quota-refresh-policy.js';
import {
  type RunnerAccountRuntime,
  RunnerAccountsManager,
} from '../src/engine/oar/runner-accounts.js';

const T0 = 1_800_000_000_000;
const tempDirs: string[] = [];

function makeRuntime(overrides: Partial<RunnerAccountRuntime> = {}): RunnerAccountRuntime {
  return {
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/agy',
      version: '1.6.4',
    }),
    authStatus: async (_inst: unknown, opts?: unknown) => {
      const env = (opts as { env?: Record<string, string> } | undefined)?.env ?? {};
      const isSecond = (env['HOME'] ?? '').includes('acct-2');
      return {
        kind: 'logged_in',
        source: 'mock',
        account: { email: isSecond ? 'second@example.com' : 'first@example.com', plan: 'pro' },
      } as never;
    },
    listModels: async () => ({ kind: 'ok', models: [{ id: 'gemini-3-pro', label: 'Gemini' }] }),
    ...overrides,
  } as RunnerAccountRuntime;
}

function makeManager(options: {
  readonly now: () => number;
  readonly accountUsage: (inst: unknown, opts?: unknown) => Promise<AccountUsageSnapshot>;
  readonly usageProbeTimeoutMs?: number;
}) {
  const home = mkdtempSync(join(tmpdir(), 'cairn-agy-event-'));
  tempDirs.push(home);
  const manager = new RunnerAccountsManager({
    home,
    now: options.now,
    ...(options.usageProbeTimeoutMs !== undefined
      ? { usageProbeTimeoutMs: options.usageProbeTimeoutMs }
      : {}),
    runtimes: { antigravity: makeRuntime({ accountUsage: options.accountUsage }) },
  });
  const a1 = manager.ensureAccount('antigravity', 'acct-1', 'First');
  const a2 = manager.ensureAccount('antigravity', 'acct-2', 'Second');
  return {
    manager,
    firstId: a1.id,
    secondId: a2.id,
    ready: () => manager.snapshot({ forceRefresh: false }),
  };
}

function iso(ms: number) {
  const parsed = utcInstantFromDate(new Date(ms));
  if (parsed === null) throw new Error('bad instant');
  return parsed;
}

describe('RunnerAccountsManager event quota integration', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('manual refresh mode still blocks background snapshot probing while ensureFreshQuota refreshes only Antigravity usage', async () => {
    expect(vendorQuotaRefreshMode('antigravity')).toBe('manual');
    let clock = T0;
    const accountUsage = vi.fn(async (_inst: unknown, opts?: unknown) => {
      const env = (opts as { env?: Record<string, string> } | undefined)?.env ?? {};
      const usedPercent = (env['HOME'] ?? '').includes('acct-1') ? 27 : 68;
      return {
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'gemini-5h',
            label: 'Gemini Five Hour',
            usedRatio: usedPercent / 100,
            durationMs: 5 * 3_600_000,
            scope: { kind: 'models', name: 'Gemini Models' },
            resetsAt: iso(clock + 3_600_000),
          },
        ],
      } as AccountUsageSnapshot;
    });
    const { manager, firstId, secondId, ready } = makeManager({
      now: () => clock,
      accountUsage,
    });

    await ready();
    await manager.snapshot({ forceRefresh: true });
    expect(accountUsage).not.toHaveBeenCalled();

    const res = manager.ensureFreshQuota({ trigger: 'panel_open' });
    expect(res.scheduled).toEqual(expect.arrayContaining([firstId, secondId]));
    await vi.advanceTimersByTimeAsync(50);
    expect(accountUsage).toHaveBeenCalledTimes(2);

    const snap = manager.cachedSnapshot();
    expect(
      snap.antigravity?.accounts.find((a) => a.id === firstId)?.usage?.windows[0]?.usedPercent,
    ).toBe(27);
    expect(
      snap.antigravity?.accounts.find((a) => a.id === secondId)?.usage?.windows[0]?.usedPercent,
    ).toBe(68);

    clock += 30_000;
    const second = manager.ensureFreshQuota({ trigger: 'tray_open' });
    expect(second.scheduled).toEqual([]);
    expect(Object.keys(second.skipped)).toHaveLength(2);

    clock += 30_000;
    const third = manager.ensureFreshQuota({ trigger: 'tray_open' });
    expect(third.scheduled).toEqual(expect.arrayContaining([firstId, secondId]));
  });

  test('repeated exhaustion on an already-limited account (unchanged fingerprint) still refreshes lastObservedAt and reschedules T3', async () => {
    let clock = T0;
    const fixedResetMs = T0 + 3_600_000;
    const accountUsage = vi.fn(
      async (): Promise<AccountUsageSnapshot> =>
        ({
          kind: 'available',
          rateLimited: true,
          windows: [
            {
              id: 'gemini-5h',
              label: 'Gemini Five Hour',
              usedRatio: 1,
              durationMs: 5 * 3_600_000,
              scope: { kind: 'models', name: 'Gemini Models' },
              resetsAt: iso(fixedResetMs),
            },
          ],
        }) as AccountUsageSnapshot,
    );
    const { manager, firstId, ready } = makeManager({ now: () => clock, accountUsage });
    await ready();

    const exhaustedObs: ObservedAccountQuota = {
      vendor: 'antigravity',
      plan: 'pro',
      rateLimited: true,
      windows: [
        {
          id: 'gemini-5h',
          name: 'gemini-5h',
          usedPercent: 100,
          scope: { kind: 'models', name: 'Gemini Models' },
          resetsAt: iso(fixedResetMs),
        },
      ],
    };

    const advance = async (ms: number) => {
      clock += ms;
      vi.setSystemTime(clock);
      await vi.advanceTimersByTimeAsync(ms);
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    };

    // Call 1 schedules T3 for T0+30s. Call 2 at T0+10s hits early return (false), coalesces timer without rescheduling.
    expect(manager.observeUsage('antigravity', firstId, exhaustedObs)).toBe(true);
    await advance(10_000);
    expect(manager.observeUsage('antigravity', firstId, exhaustedObs)).toBe(false);
    await advance(10_000); // T0+20s: timer NOT rescheduled to T0+40s, so still zero calls
    expect(accountUsage).not.toHaveBeenCalled();
    await advance(11_000); // T0+31s: timer fired at T0+30s -> probe #1 runs once
    expect(accountUsage).toHaveBeenCalledTimes(1);

    // Probe #1 finished at T0+30s (lastAttemptAt=T0+30s). A repeated identical exhaustion at T0+40s
    // returns false via early return but must still update lastObservedAt to T0+40s.
    await advance(9_000); // T0+40s
    expect(manager.observeUsage('antigravity', firstId, exhaustedObs)).toBe(false);

    // T3 timer fires at T0+70s (elapsed 40s < 60s min gap) -> one retry lands at >=60s min gap (T0+90.25s).
    // Because lastObservedAt (T0+40s) > lastAttemptAt (T0+30s), retry probe #2 runs once and stops.
    await advance(51_000); // T0+91s
    expect(accountUsage).toHaveBeenCalledTimes(2);
    await advance(60 * 60_000);
    expect(accountUsage).toHaveBeenCalledTimes(2);
  });

  test('notifyAntigravityTurnQuotaLimit coalesces repeated numeric-429 notifications into one narrow /usage read on the target account only', async () => {
    const clock = T0;
    const seenHomes: string[] = [];
    const accountUsage = vi.fn(
      async (_inst: unknown, opts?: unknown): Promise<AccountUsageSnapshot> => {
        const env = (opts as { env?: Record<string, string> } | undefined)?.env ?? {};
        seenHomes.push(env['HOME'] ?? '');
        return {
          kind: 'available',
          rateLimited: false,
          windows: [
            {
              id: 'gemini-5h',
              label: 'Gemini Five Hour',
              usedRatio: 0.44,
              durationMs: 5 * 3_600_000,
              scope: { kind: 'models', name: 'Gemini Models' },
              resetsAt: iso(clock + 3_600_000),
            },
          ],
        } as AccountUsageSnapshot;
      },
    );
    const { manager, firstId, secondId, ready } = makeManager({ now: () => clock, accountUsage });
    await ready();
    expect(accountUsage).not.toHaveBeenCalled();

    manager.notifyAntigravityTurnQuotaLimit(firstId);
    manager.notifyAntigravityTurnQuotaLimit(firstId);
    await vi.advanceTimersByTimeAsync(30_000);
    for (let i = 0; i < 30; i += 1) await Promise.resolve();

    expect(accountUsage).toHaveBeenCalledTimes(1);
    expect(seenHomes.every((h) => h.includes(firstId))).toBe(true);
    const snap = manager.cachedSnapshot();
    expect(
      snap.antigravity?.accounts.find((a) => a.id === firstId)?.usage?.windows[0]?.usedPercent,
    ).toBe(44);
    expect(snap.antigravity?.accounts.find((a) => a.id === secondId)?.usage).toBeUndefined();
    // Pure turn notification itself never flipped account state before probe ran.
    expect(snap.antigravity?.accounts.find((a) => a.id === firstId)?.state).toBe('signed-in');
  });
});
