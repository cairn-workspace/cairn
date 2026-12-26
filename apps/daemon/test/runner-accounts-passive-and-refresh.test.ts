import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineAccountUsageWindow } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { nextAccountRefreshAt } from '../src/machine-oar-runner/capabilities.js';
import {
  computeRateLimitBackoffMs,
  mergeActiveProbeWindows,
  mergeObservedUsageWindows,
  shouldRunActiveUsageProbe,
  vendorUsageTtlMs,
} from '../src/runtime/oar/runner-accounts/quota-refresh-policy.js';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('quota refresh policy & passive observation', () => {
  test('enforces per-vendor TTL, first-time immediate probe, exhausted resetsAt + 30s, and forceRefresh bypass', () => {
    expect(vendorUsageTtlMs('claude')).toBe(15 * 60_000);
    expect(vendorUsageTtlMs('codex')).toBe(5 * 60_000);
    expect(vendorUsageTtlMs('antigravity')).toBe(60 * 60_000);

    const now = 1_700_000_000_000;
    expect(shouldRunActiveUsageProbe({ vendor: 'claude', nowMs: now })).toBe(true);
    expect(
      shouldRunActiveUsageProbe({
        vendor: 'claude',
        nowMs: now + 10 * 60_000,
        lastProbedAt: now,
      }),
    ).toBe(false);
    expect(
      shouldRunActiveUsageProbe({
        vendor: 'claude',
        nowMs: now + 15 * 60_000,
        lastProbedAt: now,
      }),
    ).toBe(true);

    const exhaustedWindows: MachineAccountUsageWindow[] = [
      {
        id: 'five_hour',
        name: '5h',
        usedPercent: 100,
        resetsAt: new Date(now + 60_000).toISOString(),
        scope: { kind: 'account' },
      },
    ];
    expect(
      shouldRunActiveUsageProbe({
        vendor: 'claude',
        nowMs: now + 89_000,
        lastProbedAt: now,
        cachedWindows: exhaustedWindows,
      }),
    ).toBe(false);
    expect(
      shouldRunActiveUsageProbe({
        vendor: 'claude',
        nowMs: now + 90_000,
        lastProbedAt: now,
        cachedWindows: exhaustedWindows,
      }),
    ).toBe(true);

    expect(
      shouldRunActiveUsageProbe({
        vendor: 'claude',
        nowMs: now + 1_000,
        lastProbedAt: now,
        backoffUntil: now + 30 * 60_000,
        forceRefresh: true,
      }),
    ).toBe(true);
  });

  test('computes 429 ladder backoff with bounded jitter and honors longer Retry-After', () => {
    expect(computeRateLimitBackoffMs(1, { random: () => 0 })).toBe(5 * 60_000);
    expect(computeRateLimitBackoffMs(2, { random: () => 0 })).toBe(15 * 60_000);
    expect(computeRateLimitBackoffMs(3, { random: () => 0 })).toBe(30 * 60_000);
    expect(computeRateLimitBackoffMs(4, { random: () => 0 })).toBe(60 * 60_000);
    expect(computeRateLimitBackoffMs(9, { random: () => 0 })).toBe(60 * 60_000);

    expect(computeRateLimitBackoffMs(1, { random: () => 1 })).toBe(6 * 60_000);
    expect(computeRateLimitBackoffMs(4, { random: () => 1 })).toBe(62 * 60_000);
    expect(computeRateLimitBackoffMs(1, { random: () => 0, retryAfterMs: 12 * 60_000 })).toBe(
      12 * 60_000,
    );
  });

  test('merges passive account windows while preserving model windows and prevents stale active probe overwrite', () => {
    const existing: MachineAccountUsageWindow[] = [
      { id: 'five_hour', name: '5h', usedPercent: 20, scope: { kind: 'account' } },
      {
        id: 'sonnet',
        name: 'Sonnet',
        usedPercent: 35,
        scope: { kind: 'model', name: 'claude-sonnet-4' },
      },
    ];
    const observed: MachineAccountUsageWindow[] = [
      { id: 'five_hour', name: '5h', usedPercent: 75, scope: { kind: 'account' } },
    ];
    const mergedPassive = mergeObservedUsageWindows(existing, observed);
    expect(mergedPassive).toEqual([
      { id: 'five_hour', name: '5h', usedPercent: 75, scope: { kind: 'account' } },
      {
        id: 'sonnet',
        name: 'Sonnet',
        usedPercent: 35,
        scope: { kind: 'model', name: 'claude-sonnet-4' },
      },
    ]);

    const staleProbeWindows: MachineAccountUsageWindow[] = [
      { id: 'five_hour', name: '5h', usedPercent: 10, scope: { kind: 'account' } },
      {
        id: 'opus',
        name: 'Opus',
        usedPercent: 50,
        scope: { kind: 'model', name: 'claude-opus-4' },
      },
    ];
    const mergedActive = mergeActiveProbeWindows(mergedPassive, staleProbeWindows, {
      probeStartedAt: 1000,
      lastObservedAt: 2000,
    });
    expect(mergedActive).toEqual([
      { id: 'five_hour', name: '5h', usedPercent: 75, scope: { kind: 'account' } },
      {
        id: 'opus',
        name: 'Opus',
        usedPercent: 50,
        scope: { kind: 'model', name: 'claude-opus-4' },
      },
    ]);
  });

  test('RunnerAccountsManager.observeLiveQuota updates in-place without triggering CLI probes and nextAccountRefreshAt uses vendor TTLs', () => {
    const home = mkdtempSync(join(tmpdir(), 'cairn-passive-quota-'));
    tempDirs.push(home);
    const nowMs = 1_700_000_000_000;
    let usageProbeCalls = 0;
    const manager = new RunnerAccountsManager({
      home,
      disableHostProbes: true,
      now: () => nowMs,
      runtimes: {
        claude: {
          installation: async () => ({ kind: 'available', command: 'claude' }),
          authStatus: async () => ({ kind: 'logged_in', identity: 'u@example.com' }),
          accountUsage: async () => {
            usageProbeCalls += 1;
            return { windows: [] };
          },
        } as never,
      },
    });
    const added = manager.ensureAccount('claude', 'acct-1', 'Work');
    const changed = manager.observeLiveQuota('claude', added.id, {
      observedAt: nowMs,
      windows: [{ id: 'five_hour', name: '5h', usedPercent: 61, scope: { kind: 'account' } }],
    });
    expect(changed).toBe(true);
    expect(usageProbeCalls).toBe(0);

    const nextClaude = nextAccountRefreshAt(
      {
        claude: {
          activeAccountId: added.id,
          accounts: [{ id: added.id, label: 'Work', state: 'signed-in', paused: false }],
        },
      },
      nowMs,
    );
    expect(nextClaude).toBe(nowMs + 15 * 60_000);
    const nextCodex = nextAccountRefreshAt(
      {
        codex: {
          activeAccountId: 'a1',
          accounts: [{ id: 'a1', label: 'Work', state: 'signed-in', paused: false }],
        },
      },
      nowMs,
    );
    expect(nextCodex).toBe(nowMs + 5 * 60_000);
  });
});
