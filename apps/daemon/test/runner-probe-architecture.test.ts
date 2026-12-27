import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOarPresenceCapabilitiesCollector,
  presenceProbeIncomplete,
} from '../src/runtime/oar/presence-capabilities.js';
import { createProviderCatalogCache } from '../src/runtime/oar/provider-catalog-cache.js';
import { decidePublication } from '../src/runtime/oar/provider-refresh-schedule.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-probe-arch-'));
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

describe('runner probe architecture invariants (#7646)', () => {
  it('hydrates warm catalog cache with zero probeRuntimes and zero duplicate antigravity/codex/devin spawns', async () => {
    vi.useFakeTimers();
    const dir = makeTempDir();
    const agyBin = join(dir, 'agy');
    const codexBin = join(dir, 'codex');
    const devinBin = join(dir, 'devin');
    const cachePath = join(dir, 'provider-catalog-cache.json');
    writeFileSync(agyBin, 'agy-v1');
    writeFileSync(codexBin, 'codex-v1');
    writeFileSync(devinBin, 'devin-v1');

    const seed = createProviderCatalogCache({ filePath: cachePath });
    seed.set(
      'antigravity',
      agyBin,
      inv('antigravity', 100, {
        version: '1.5.25',
        models: [{ id: 'gemini-4', name: 'Gemini 4' }],
      }),
    );
    seed.set('codex', codexBin, inv('codex', 200, { version: '0.12.0' }));
    seed.set('devin', devinBin, inv('devin', 300, { version: '2.1.0', authState: 'logged_out' }));

    const agyInstall = vi.fn(async () => ({ kind: 'not_found' as const }));
    const codexInstall = vi.fn(async () => ({ kind: 'not_found' as const }));
    const devinInstall = vi.fn(async () => ({ kind: 'not_found' as const }));
    const probeRuntimes = vi.fn(async () => []);
    const probeOneRuntime = vi.fn(async () => undefined);

    const stubAgy: SessionlessRuntime = { id: 'antigravity', installation: agyInstall };
    const stubCodex: SessionlessRuntime = { id: 'codex', installation: codexInstall };
    const stubDevin: SessionlessRuntime = { id: 'devin', installation: devinInstall };

    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: stubAgy,
      codex: stubCodex,
      devin: stubDevin,
      skillRuntimes: [],
      catalogCache: createProviderCatalogCache({ filePath: cachePath }),
      resolveRuntimeBinary: (id) =>
        id === 'antigravity' ? agyBin : id === 'codex' ? codexBin : devinBin,
      probeRuntimes,
      probeOneRuntime,
    });

    const initial = await collector();
    expect(probeRuntimes).not.toHaveBeenCalled();
    expect(probeOneRuntime).not.toHaveBeenCalled();
    expect(agyInstall).not.toHaveBeenCalled();
    expect(codexInstall).not.toHaveBeenCalled();
    expect(devinInstall).not.toHaveBeenCalled();
    expect(initial.antigravity).toMatchObject({
      installed: true,
      version: '1.5.25',
      authenticated: true,
      models: [{ id: 'gemini-4', name: 'Gemini 4' }],
    });
    expect(initial.codexLogin).toEqual({ state: 'ok' });
    expect(initial.devin).toEqual({ installed: true, version: '2.1.0' });
  });

  it('does not treat logged-out devin, unsupported minimax-code auth, or on-demand non-core runtimes as incomplete', async () => {
    vi.useFakeTimers();
    const runtimes: OarRuntimeInventoryEntry[] = [
      inv('devin', 1, { authState: 'logged_out' }),
      inv('minimax-code', 1, { authState: 'unknown', reason: 'auth unsupported' }),
      inv('codebuddy', 1, { authState: 'logged_in' }),
    ];

    expect(
      presenceProbeIncomplete({
        devin: { installed: true, version: '2.1.0' },
        runtimes,
      }),
    ).toBe(false);

    let probeRuntimesCalls = 0;
    const probeOneRuntime = vi.fn(async () => undefined);
    const collector = createOarPresenceCapabilitiesCollector({
      skillRuntimes: [],
      incompleteProbeRetryDelaysMs: [10, 20],
      probeRuntimes: async () => {
        probeRuntimesCalls += 1;
        return runtimes;
      },
      probeOneRuntime,
    });

    await collector();
    await vi.advanceTimersByTimeAsync(200);
    expect(probeRuntimesCalls).toBe(1);
    expect(probeOneRuntime).not.toHaveBeenCalled();
  });

  it('retries only the single genuinely incomplete runtime via probeOneRuntime and never calls probeRuntimes globally', async () => {
    vi.useFakeTimers();
    const claudeIncomplete = inv('claude', 1, { authState: 'logged_in' });
    const codexHealthy = inv('codex', 1, {
      authState: 'logged_in',
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
    });
    const devinLoggedOut = inv('devin', 1, { authState: 'logged_out' });

    let probeRuntimesCalls = 0;
    const probeOneRuntime = vi.fn(async (id: string) => {
      if (id === 'claude') {
        return inv('claude', 2, {
          authState: 'logged_in',
          models: [{ id: 'opus', name: 'Opus' }],
        });
      }
      return undefined;
    });

    const collector = createOarPresenceCapabilitiesCollector({
      skillRuntimes: [],
      incompleteProbeRetryDelaysMs: [20, 40],
      probeRuntimes: async () => {
        probeRuntimesCalls += 1;
        return [claudeIncomplete, codexHealthy, devinLoggedOut];
      },
      probeOneRuntime,
    });

    await collector();
    expect(probeRuntimesCalls).toBe(1);

    await vi.advanceTimersByTimeAsync(50);
    expect(probeRuntimesCalls).toBe(1);
    expect(probeOneRuntime).toHaveBeenCalledTimes(1);
    expect(probeOneRuntime).toHaveBeenCalledWith('claude');

    const after = await collector();
    expect(after.runtimes?.find((r) => r.runtime === 'claude')?.models?.map((m) => m.id)).toEqual([
      'opus',
    ]);
    expect(after.runtimes?.find((r) => r.runtime === 'codex')?.models?.map((m) => m.id)).toEqual([
      'gpt-5',
    ]);
  });

  it('preserves existing healthy cached runtime entry when a background refresh fails or times out (decidePublication)', () => {
    const healthy = inv('claude', 100, {
      authState: 'logged_in',
      models: [{ id: 'opus', name: 'Opus' }],
    });
    const failed = inv('claude', 200, {
      installState: 'failed',
      authState: 'unknown',
      reason: 'probe timed out',
    });
    const degradedUnknown = inv('claude', 200, {
      installState: 'available',
      authState: 'unknown',
      reason: 'auth status timed out',
    });
    const freshLoggedOut = inv('claude', 200, {
      installState: 'available',
      authState: 'logged_out',
    });

    expect(decidePublication(healthy, failed)).toBe('keep_previous');
    expect(decidePublication(healthy, degradedUnknown)).toBe('keep_previous');
    expect(decidePublication(healthy, freshLoggedOut)).toBe('publish');
    expect(decidePublication(undefined, failed)).toBe('publish');
  });
});
