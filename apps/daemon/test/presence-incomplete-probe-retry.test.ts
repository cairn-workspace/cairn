import type { Runtime } from '@botiverse/oar';
import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOarPresenceCapabilitiesCollector,
  presenceProbeIncomplete,
} from '../src/runtime/oar/presence-capabilities.js';
import type { ProviderCatalogCache } from '../src/runtime/oar/provider-catalog-cache.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';

const absent: SessionlessRuntime = {
  id: 'stub-absent',
  installation: async () => ({ kind: 'not_found', checked: [] }),
};

const claudeBase = {
  runtime: 'claude',
  installState: 'available',
  installable: true,
  authState: 'logged_in',
  probedAt: 1,
} as const;

describe('presence runtime inventory after a probe that timed out', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('probes again so models a slow machine missed on startup show up later', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      incompleteProbeRetryDelaysMs: [20, 20],
      probeRuntimes: async (): Promise<OarRuntimeInventoryEntry[]> => {
        calls += 1;
        return [
          calls === 1
            ? { ...claudeBase }
            : { ...claudeBase, models: [{ id: 'opus', name: 'Opus 5.5' }] },
        ];
      },
    });
    await collector();
    await vi.advanceTimersByTimeAsync(200);
    const after = await collector();
    expect(after.runtimes?.[0]?.models?.map((m) => m.id)).toEqual(['opus']);
    expect(calls).toBe(2);
  });

  it('stops probing once the retry budget is spent', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      incompleteProbeRetryDelaysMs: [10, 10],
      probeRuntimes: async (): Promise<OarRuntimeInventoryEntry[]> => {
        calls += 1;
        return [{ ...claudeBase }];
      },
    });
    await collector();
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toBe(3);
  });

  it('does not treat runner-only ACP runtimes without models as incomplete while still retrying claude', async () => {
    vi.useFakeTimers();
    const doubaoEntry: OarRuntimeInventoryEntry = {
      runtime: 'doubao',
      installState: 'available',
      installable: true,
      authState: 'logged_in',
      probedAt: 1,
    };
    expect(presenceProbeIncomplete({ runtimes: [doubaoEntry] })).toBe(false);
    expect(presenceProbeIncomplete({ runtimes: [{ ...claudeBase }] })).toBe(true);

    let calls = 0;
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      incompleteProbeRetryDelaysMs: [10, 10],
      probeRuntimes: async (): Promise<OarRuntimeInventoryEntry[]> => {
        calls += 1;
        return [doubaoEntry];
      },
    });
    await collector();
    await vi.advanceTimersByTimeAsync(120);
    expect(calls).toBe(1);
  });

  it('does not treat logged_out devin or unsupported authStatus runtimes as incomplete', () => {
    expect(
      presenceProbeIncomplete({
        devin: { installed: true },
        runtimes: [
          {
            runtime: 'devin',
            installState: 'available',
            installable: true,
            authState: 'logged_out',
            probedAt: 1,
          },
          {
            runtime: 'minimax-code',
            installState: 'available',
            installable: true,
            authState: 'unknown',
            reason: 'auth status unsupported',
            probedAt: 1,
          },
        ],
      }),
    ).toBe(false);

    expect(
      presenceProbeIncomplete({
        devin: { installed: true },
        runtimes: [
          {
            runtime: 'devin',
            installState: 'available',
            installable: true,
            authState: 'logged_in',
            probedAt: 1,
          },
        ],
      }),
    ).toBe(true);

    expect(
      presenceProbeIncomplete({
        runtimes: [
          {
            runtime: 'minimax-code',
            installState: 'available',
            installable: true,
            authState: 'unknown',
            probedAt: 1,
          },
        ],
      }),
    ).toBe(true);
  });

  it('retries only the incomplete runtime via probeOneRuntime without re-probing healthy cached runtimes', async () => {
    vi.useFakeTimers();
    const codexEntry: OarRuntimeInventoryEntry = {
      runtime: 'codex',
      installState: 'available',
      installable: true,
      authState: 'logged_in',
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
      probedAt: 1,
    };
    const cacheSet = vi.fn();
    const cacheInvalidate = vi.fn();
    const catalogCache: ProviderCatalogCache = {
      filePath: '/tmp/test-provider-catalog-cache.json',
      hydrateMatching: () => ({ matched: [], invalidated: [] }),
      get: () => undefined,
      getEntry: () => undefined,
      set: cacheSet,
      invalidate: cacheInvalidate,
      snapshot: () => [],
    };
    const probeRuntimes = vi.fn(
      async (): Promise<OarRuntimeInventoryEntry[]> => [{ ...claudeBase }, codexEntry],
    );
    const probeOneRuntime = vi.fn(
      async (runtimeId: string): Promise<OarRuntimeInventoryEntry | undefined> => {
        if (runtimeId === 'claude') {
          return { ...claudeBase, models: [{ id: 'opus', name: 'Opus 5.5' }] };
        }
        return undefined;
      },
    );

    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      catalogCache,
      incompleteProbeRetryDelaysMs: [20, 20],
      probeRuntimes,
      probeOneRuntime,
    });

    await collector();
    await vi.advanceTimersByTimeAsync(100);
    const after = await collector();

    expect(probeRuntimes).toHaveBeenCalledTimes(1);
    expect(probeOneRuntime.mock.calls.map((c) => c[0])).toEqual(['claude']);
    expect(cacheInvalidate).not.toHaveBeenCalled();
    expect(cacheSet.mock.calls.filter((c) => c[0] === 'codex')).toHaveLength(1);
    expect(after.runtimes?.find((r) => r.runtime === 'claude')?.models?.map((m) => m.id)).toEqual([
      'opus',
    ]);
    expect(after.runtimes?.find((r) => r.runtime === 'codex')?.models?.map((m) => m.id)).toEqual([
      'gpt-5',
    ]);
  });

  it('bounds probeInstalledSkills concurrency to 2', async () => {
    let active = 0;
    let peak = 0;
    const skillRuntimes: Pick<Runtime, 'id' | 'installation' | 'skills'>[] = Array.from(
      { length: 6 },
      (_, i) => ({
        id: `rt-${i}`,
        async installation() {
          active += 1;
          if (active > peak) peak = active;
          try {
            await new Promise((resolve) => setTimeout(resolve, 10));
            return { kind: 'not_found' as const, checked: [] };
          } finally {
            active -= 1;
          }
        },
        skills: async () => ({ kind: 'ok' as const, skills: [] }),
      }),
    );

    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      skillRuntimes,
      probeRuntimes: async () => [],
    });

    await collector();
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThanOrEqual(1);
  });
});
