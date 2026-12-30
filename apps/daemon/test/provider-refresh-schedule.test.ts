import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOarPresenceCapabilitiesCollector } from '../src/runtime/oar/presence-capabilities.js';
import { createProviderCatalogCache } from '../src/runtime/oar/provider-catalog-cache.js';
import { createProviderRefreshSchedule } from '../src/runtime/oar/provider-refresh-schedule.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';

const tempDirs: string[] = [];

const absent: SessionlessRuntime = {
  id: 'stub-absent',
  installation: async () => ({ kind: 'not_found', checked: [] }),
};

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-refresh-sched-'));
  tempDirs.push(dir);
  return dir;
}

function inv(
  runtime: OarRuntimeInventoryEntry['runtime'],
  probedAt: number,
  overrides: Partial<OarRuntimeInventoryEntry> = {},
): OarRuntimeInventoryEntry {
  return {
    runtime,
    installState: 'available',
    version: '1.0.0',
    installable: true,
    authState: 'logged_in',
    probedAt,
    ...overrides,
  };
}

afterEach(() => {
  vi.useRealTimers();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('provider refresh schedule', () => {
  it('staggers ticks at intervalMs / eligibleCount and refreshes only the single stalest installed CLI', async () => {
    vi.useFakeTimers();
    let clock = 1_000_000;
    const refreshed: string[] = [];

    const schedule = createProviderRefreshSchedule({
      intervalMs: 30_000,
      now: () => clock,
      refreshOne: async (id) => {
        refreshed.push(id);
      },
    });

    schedule.setProviders([
      inv('claude', 200),
      inv('codex', 100),
      inv('opencode', 300),
      inv('cursor', 0, { installState: 'not_found' }),
      inv('qoder', 0, { installState: 'unsupported', reason: 'dependency_missing: qoder sdk' }),
      inv('devin', 0, { installState: 'failed', reason: 'dependency_missing' }),
    ]);

    expect(schedule.eligibleProviders()).toEqual(['claude', 'codex', 'opencode']);
    expect(schedule.tickDelayMs()).toBe(10_000);

    schedule.start();

    clock += 9_999;
    await vi.advanceTimersByTimeAsync(9_999);
    expect(refreshed).toEqual([]);

    clock += 1;
    await vi.advanceTimersByTimeAsync(1);
    expect(refreshed).toEqual(['codex']);

    clock += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshed).toEqual(['codex', 'claude']);

    clock += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshed).toEqual(['codex', 'claude', 'opencode']);

    clock += 10_000;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(refreshed).toEqual(['codex', 'claude', 'opencode', 'codex']);

    schedule.stop();
  });

  it('logs errors without retrying all providers and stops on AbortSignal', async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const logs: string[] = [];
    const calls: string[] = [];

    const schedule = createProviderRefreshSchedule({
      intervalMs: 20_000,
      signal: controller.signal,
      log: (line) => logs.push(line),
      refreshOne: async (id) => {
        calls.push(id);
        if (id === 'claude') throw new Error('cli exploded');
      },
    });

    schedule.setProviders([inv('claude', 10), inv('codex', 20)]);
    schedule.start();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls).toEqual(['claude']);
    expect(logs.some((line) => line.includes('cli exploded'))).toBe(true);

    controller.abort();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(calls).toEqual(['claude']);
    expect(schedule.isRunning()).toBe(false);
  });

  it('skips spawning probeRuntimes on restart when catalog cache fingerprints match and refreshes one runtime per tick', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const claudeBin = join(dir, 'claude');
    const codexBin = join(dir, 'codex');
    const cachePath = join(dir, 'provider-catalog-cache.json');
    writeFileSync(claudeBin, 'claude-v1');
    writeFileSync(codexBin, 'codex-v1');

    const seed = createProviderCatalogCache({ filePath: cachePath });
    seed.set('claude', claudeBin, inv('claude', 100, { models: [{ id: 'c1', name: 'C1' }] }));
    seed.set('codex', codexBin, inv('codex', 200, { models: [{ id: 'x1', name: 'X1' }] }));

    const probeRuntimes = vi.fn(async () => []);
    const probeOneRuntime = vi.fn(async (id: string) =>
      inv(id as OarRuntimeInventoryEntry['runtime'], 500, {
        models: [{ id: `${id}-fresh`, name: `${id} fresh` }],
      }),
    );

    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      catalogCache: createProviderCatalogCache({ filePath: cachePath }),
      resolveRuntimeBinary: (id) => (id === 'claude' ? claudeBin : codexBin),
      refreshIntervalMs: 20_000,
      probeRuntimes,
      probeOneRuntime,
    });

    const initial = await collector();
    expect(probeRuntimes).not.toHaveBeenCalled();
    expect(initial.runtimes?.map((r) => r.runtime)).toEqual(['claude', 'codex']);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(probeOneRuntime).toHaveBeenCalledTimes(1);
    expect(probeOneRuntime).toHaveBeenCalledWith('claude');

    const afterTick = await collector();
    expect(afterTick.runtimes?.find((r) => r.runtime === 'claude')?.models?.[0]?.id).toBe(
      'claude-fresh',
    );
  });

  it('preserves cached runtime models in memory and catalog cache when listModels times out on refresh, and clears on logout or empty list', async () => {
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'cairn-provider-refresh-timeout-'));
    tempDirs.push(dir);
    const claudeBin = join(dir, 'claude');
    writeFileSync(claudeBin, '#!/bin/sh\n');
    const cachePath = join(dir, 'catalog.json');

    const seed = createProviderCatalogCache({ filePath: cachePath });
    seed.set(
      'claude',
      claudeBin,
      inv('claude', 100, {
        accountLabel: 'alice@example.com',
        models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
      }),
    );

    let nextSingle: OarRuntimeInventoryEntry = inv('claude', 500, {
      accountLabel: 'alice@example.com',
    });
    const probeRuntimes = vi.fn(async () => [
      inv('claude', 600, { accountLabel: 'alice@example.com' }),
    ]);
    const probeOneRuntime = vi.fn(async () => nextSingle);

    const catalogCache = createProviderCatalogCache({ filePath: cachePath });
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      catalogCache,
      resolveRuntimeBinary: () => claudeBin,
      refreshIntervalMs: 20_000,
      probeRuntimes,
      probeOneRuntime,
    });

    await collector();
    await vi.advanceTimersByTimeAsync(20_000);
    const afterStaggeredTimeout = await collector();
    expect(
      afterStaggeredTimeout.runtimes?.find((r) => r.runtime === 'claude')?.models?.map((m) => m.id),
    ).toEqual(['claude-sonnet-4-6']);
    expect(catalogCache.getEntry('claude')?.entry.models?.map((m) => m.id)).toEqual([
      'claude-sonnet-4-6',
    ]);

    await collector.refresh();
    await vi.advanceTimersByTimeAsync(100);
    const afterFullTimeout = await collector();
    expect(
      afterFullTimeout.runtimes?.find((r) => r.runtime === 'claude')?.models?.map((m) => m.id),
    ).toEqual(['claude-sonnet-4-6']);

    nextSingle = inv('claude', 700, { authState: 'logged_out' });
    await vi.advanceTimersByTimeAsync(20_000);
    const afterLogout = await collector();
    expect(afterLogout.runtimes?.find((r) => r.runtime === 'claude')?.models).toBeUndefined();

    nextSingle = inv('claude', 800, {
      accountLabel: 'bob@example.com',
      models: [{ id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }],
    });
    await vi.advanceTimersByTimeAsync(20_000);
    nextSingle = inv('claude', 900, {
      accountLabel: 'bob@example.com',
      models: [],
    });
    await vi.advanceTimersByTimeAsync(20_000);
    const afterExplicitEmpty = await collector();
    expect(afterExplicitEmpty.runtimes?.find((r) => r.runtime === 'claude')?.models).toEqual([]);
  });
});
