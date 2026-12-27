import { MANAGED_INSTALL_RUNTIME_IDS } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { type ManagedRuntimeLike, probeAllManagedRuntimes } from '../src/managed-install.js';

function makeDelayedRuntime(
  id: string,
  onStart: () => void,
  onEnd: () => void,
  delayMs: number,
): ManagedRuntimeLike {
  return {
    id,
    installation: async () => {
      onStart();
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      onEnd();
      return { kind: 'not_found' };
    },
  };
}

describe('probeAllManagedRuntimes concurrency cap', () => {
  it('caps default probe concurrency to 2 and preserves runtime order', async () => {
    let active = 0;
    let peak = 0;
    const runtimes: Record<string, ManagedRuntimeLike> = {};
    for (const id of MANAGED_INSTALL_RUNTIME_IDS) {
      runtimes[id] = makeDelayedRuntime(
        id,
        () => {
          active += 1;
          peak = Math.max(peak, active);
        },
        () => {
          active -= 1;
        },
        5,
      );
    }

    const entries = await probeAllManagedRuntimes({ runtimes, timeoutMs: 2_000 });
    expect(entries.map((e) => e.runtime)).toEqual([...MANAGED_INSTALL_RUNTIME_IDS]);
    expect(peak).toBeLessThanOrEqual(2);
    expect(peak).toBeGreaterThanOrEqual(1);
  });

  it('respects an explicit concurrency override', async () => {
    let active = 0;
    let peak = 0;
    const runtimes: Record<string, ManagedRuntimeLike> = {};
    for (const id of MANAGED_INSTALL_RUNTIME_IDS) {
      runtimes[id] = makeDelayedRuntime(
        id,
        () => {
          active += 1;
          peak = Math.max(peak, active);
        },
        () => {
          active -= 1;
        },
        5,
      );
    }

    const entries = await probeAllManagedRuntimes({
      runtimes,
      timeoutMs: 2_000,
      concurrency: 3,
    });
    expect(entries.map((e) => e.runtime)).toEqual([...MANAGED_INSTALL_RUNTIME_IDS]);
    expect(peak).toBeLessThanOrEqual(3);
    expect(peak).toBeGreaterThanOrEqual(2);
  });
});
