import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { createOarPresenceCapabilitiesCollector } from '../src/runtime/oar/presence-capabilities.js';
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
  it('probes again so models a slow machine missed on startup show up later', async () => {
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
    await new Promise((resolve) => setTimeout(resolve, 200));
    const after = await collector();
    expect(after.runtimes?.[0]?.models?.map((m) => m.id)).toEqual(['opus']);
    expect(calls).toBe(2);
  });

  it('stops probing once the retry budget is spent', async () => {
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
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(calls).toBe(3);
  });
});
