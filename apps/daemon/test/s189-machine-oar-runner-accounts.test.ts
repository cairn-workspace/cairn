import type { MachineCapabilities } from '@cairn/shared';
import { describe, expect, test, vi } from 'vitest';
import { createCachedAccountProber } from '../src/machine-oar-runner.js';

describe('s189 machine-oar-runner cached account prober', () => {
  test('slow accounts.snapshot() does not trigger an infinite sendPresence loop', async () => {
    let resolveSnap!: (value: MachineCapabilities['accounts']) => void;
    const snapshot = vi.fn(
      () =>
        new Promise<MachineCapabilities['accounts']>((resolve) => {
          resolveSnap = resolve;
        }),
    );
    const prober = createCachedAccountProber({
      snapshot,
      withGrace: async () => undefined,
    });

    let latePresenceCalls = 0;
    const first = await prober.probe(() => {
      latePresenceCalls += 1;
    });
    expect(first).toBeUndefined();
    expect(snapshot).toHaveBeenCalledTimes(1);

    // Concurrent presence tick while snapshot is in flight reuses the in-flight probe.
    await prober.probe();
    expect(snapshot).toHaveBeenCalledTimes(1);

    // Late resolution triggers ONE follow-up presence, which reads cache without re-probing.
    resolveSnap({ claude: { activeAccountId: 'a1', accounts: [] } });
    await Promise.resolve();
    await Promise.resolve();
    expect(latePresenceCalls).toBe(1);

    const followUp = await prober.probe();
    expect(followUp).toEqual({ claude: { activeAccountId: 'a1', accounts: [] } });
    expect(snapshot).toHaveBeenCalledTimes(1);

    // Marking dirty explicitly triggers one fresh snapshot.
    prober.markDirty();
    const proberFast = createCachedAccountProber({
      snapshot: vi.fn(async () => ({ claude: { activeAccountId: 'a2', accounts: [] } })),
      withGrace: async (p) => await p,
    });
    expect(await proberFast.probe()).toEqual({ claude: { activeAccountId: 'a2', accounts: [] } });
  });

  test('failed snapshot marks completed and does not spin in a retry loop', async () => {
    const errors: unknown[] = [];
    const snapshot = vi.fn(async () => {
      throw new Error('cli failed');
    });
    const prober = createCachedAccountProber({
      snapshot,
      onError: (err) => errors.push(err),
      withGrace: async (p) => await p,
    });
    expect(await prober.probe()).toBeUndefined();
    expect(await prober.probe()).toBeUndefined();
    expect(snapshot).toHaveBeenCalledTimes(1);
    expect(errors).toHaveLength(1);
  });
});
