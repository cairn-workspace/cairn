import type { InstallationSnapshot } from '@botiverse/oar';
import { MANAGED_INSTALL_RUNTIME_IDS, type ManagedInstallRuntime } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { type ManagedRuntimeLike, probeAllManagedRuntimes } from '../src/index.js';

function makeDelayedRuntime(
  id: string,
  track: { active: number; peak: number },
  delayMs = 10,
): ManagedRuntimeLike {
  return {
    id,
    async installation(): Promise<InstallationSnapshot> {
      track.active += 1;
      if (track.active > track.peak) track.peak = track.active;
      try {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        return { kind: 'not_found', checked: [] };
      } finally {
        track.active -= 1;
      }
    },
  };
}

describe('probeAllManagedRuntimes concurrency cap', () => {
  it('caps peak concurrent runtime probes at 2 by default', async () => {
    const track = { active: 0, peak: 0 };
    const runtimes = Object.fromEntries(
      MANAGED_INSTALL_RUNTIME_IDS.map((id) => [id, makeDelayedRuntime(id, track)]),
    ) as Record<ManagedInstallRuntime, ManagedRuntimeLike>;

    const results = await probeAllManagedRuntimes({ runtimes, includeModels: false });

    expect(results.map((r) => r.runtime)).toEqual([...MANAGED_INSTALL_RUNTIME_IDS]);
    expect(track.peak).toBeLessThanOrEqual(2);
    expect(track.peak).toBeGreaterThanOrEqual(1);
  });
});
