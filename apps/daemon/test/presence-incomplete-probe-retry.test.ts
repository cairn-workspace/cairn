import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOarPresenceCapabilitiesCollector,
  presenceProbeIncomplete,
} from '../src/runtime/oar/presence-capabilities.js';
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

  it('ignores devin models === undefined when devin is logged_out or not available', () => {
    expect(
      presenceProbeIncomplete({
        devin: { installed: true, version: '2.1.0' },
        runtimes: [
          {
            runtime: 'devin',
            installState: 'available',
            installable: true,
            authState: 'logged_out',
            probedAt: 1,
          },
        ],
      }),
    ).toBe(false);

    expect(
      presenceProbeIncomplete({
        devin: { installed: true, version: '2.1.0' },
        runtimes: [
          {
            runtime: 'devin',
            installState: 'not_found',
            installable: true,
            authState: 'unsupported',
            probedAt: 1,
          },
        ],
      }),
    ).toBe(false);
  });

  it('ignores authState === unknown when reason indicates unsupported', () => {
    expect(
      presenceProbeIncomplete({
        runtimes: [
          {
            runtime: 'minimax-code',
            installState: 'available',
            installable: true,
            authState: 'unknown',
            reason: 'authStatus unsupported',
            probedAt: 1,
          },
        ],
      }),
    ).toBe(false);

    expect(
      presenceProbeIncomplete({
        runtimes: [
          {
            runtime: 'claude',
            installState: 'available',
            installable: true,
            authState: 'unknown',
            reason: 'timed out',
            probedAt: 1,
          },
        ],
      }),
    ).toBe(true);
  });

  it('retries only incomplete runtimes via probeOneRuntime with concurrency <= 2 without global re-probe', async () => {
    vi.useFakeTimers();
    let fullCalls = 0;
    const retriedIds: string[] = [];
    let active = 0;
    let peak = 0;

    const completeCodex: OarRuntimeInventoryEntry = {
      runtime: 'codex',
      installState: 'available',
      installable: true,
      authState: 'logged_in',
      models: [{ id: 'gpt-5', name: 'GPT-5' }],
      probedAt: 1,
    };
    const incompleteEntries: OarRuntimeInventoryEntry[] = [
      { ...claudeBase, runtime: 'claude' },
      { ...claudeBase, runtime: 'kimi' },
      { ...claudeBase, runtime: 'opencode' },
      completeCodex,
    ];

    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      incompleteProbeRetryDelaysMs: [20, 20],
      probeRuntimes: async () => {
        fullCalls += 1;
        return incompleteEntries;
      },
      probeOneRuntime: async (runtimeId) => {
        retriedIds.push(runtimeId);
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return {
          ...claudeBase,
          runtime: runtimeId as OarRuntimeInventoryEntry['runtime'],
          models: [{ id: `${runtimeId}-model`, name: runtimeId }],
        };
      },
    });

    await collector();
    await vi.advanceTimersByTimeAsync(100);
    const after = await collector();

    expect(fullCalls).toBe(1);
    expect(retriedIds.sort()).toEqual(['claude', 'kimi', 'opencode']);
    expect(peak).toBeLessThanOrEqual(2);
    expect(after.runtimes?.find((r) => r.runtime === 'claude')?.models?.[0]?.id).toBe(
      'claude-model',
    );
    expect(after.runtimes?.find((r) => r.runtime === 'codex')?.models?.[0]?.id).toBe('gpt-5');
  });

  it('caps probeInstalledSkills installation probe concurrency to <= 2', async () => {
    let active = 0;
    let peak = 0;
    const skillRuntimes = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
      id,
      installation: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return { kind: 'not_found' as const, checked: [] };
      },
      skills: async () => ({
        kind: 'unsupported' as const,
        code: 'installation_unsupported' as const,
        reason: 'stub',
      }),
    }));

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
