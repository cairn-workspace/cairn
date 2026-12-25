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
});
