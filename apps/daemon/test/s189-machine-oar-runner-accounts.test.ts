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

    await prober.probe();
    expect(snapshot).toHaveBeenCalledTimes(1);

    resolveSnap({ claude: { activeAccountId: 'a1', accounts: [] } });
    await Promise.resolve();
    await Promise.resolve();
    expect(latePresenceCalls).toBe(1);

    const followUp = await prober.probe();
    expect(followUp).toEqual({ claude: { activeAccountId: 'a1', accounts: [] } });
    expect(snapshot).toHaveBeenCalledTimes(1);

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

describe('cached account prober refreshes on its own', () => {
  const exhausted = (resetsAt: number): MachineCapabilities['accounts'] => ({
    antigravity: {
      activeAccountId: 'a1',
      accounts: [
        {
          id: 'a1',
          label: 'a1',
          state: 'limited',
          paused: false,
          usage: {
            updatedAt: 0,
            windows: [
              { name: 'gemini-5h', usedPercent: 100, resetsAt: new Date(resetsAt).toISOString() },
            ],
          },
        },
      ],
    },
  });

  test('re-probes once an exhausted window has reset, not before', async () => {
    let clock = 1_000_000;
    const snapshot = vi.fn(async () => exhausted(clock + 5 * 60_000));
    const prober = createCachedAccountProber({
      snapshot,
      withGrace: async (p) => await p,
      now: () => clock,
    });
    await prober.probe();
    clock += 4 * 60_000;
    await prober.probe();
    expect(snapshot).toHaveBeenCalledTimes(1);
    clock += 2 * 60_000;
    await prober.probe();
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  test('re-probes after the refresh interval even when nothing is exhausted', async () => {
    let clock = 1_000_000;
    const snapshot = vi.fn(async () => ({ claude: { activeAccountId: 'a', accounts: [] } }));
    const prober = createCachedAccountProber({
      snapshot,
      withGrace: async (p) => await p,
      now: () => clock,
      refreshMs: 10 * 60_000,
    });
    await prober.probe();
    clock += 9 * 60_000;
    await prober.probe();
    expect(snapshot).toHaveBeenCalledTimes(1);
    clock += 2 * 60_000;
    await prober.probe();
    expect(snapshot).toHaveBeenCalledTimes(2);
  });

  test('markDirty during an in-flight probe schedules another refresh and grace fallback overlays patched holds', async () => {
    const resolves: Array<(value: MachineCapabilities['accounts']) => void> = [];
    const snapshot = vi.fn(
      () =>
        new Promise<MachineCapabilities['accounts']>((resolve) => {
          resolves.push(resolve);
        }),
    );
    let patched = false;
    const prober = createCachedAccountProber({
      snapshot,
      withGrace: async () => undefined,
      overlayCached: (cached) =>
        patched && cached?.claude
          ? {
              claude: {
                ...cached.claude,
                accounts: cached.claude.accounts.map((entry) => ({
                  ...entry,
                  state: 'limited' as const,
                  limitedUntil: 9_999_999,
                })),
              },
            }
          : cached,
    });

    let lateCalls = 0;
    await prober.probe(() => {
      lateCalls += 1;
    });
    expect(snapshot).toHaveBeenCalledTimes(1);

    patched = true;
    prober.markDirty();
    resolves[0]?.({
      claude: {
        activeAccountId: 'a1',
        accounts: [{ id: 'a1', label: 'A1', state: 'signed-in', paused: false }],
      },
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(lateCalls).toBe(1);

    const duringSecond = await prober.probe();
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(duringSecond?.claude?.accounts[0]).toMatchObject({
      state: 'limited',
      limitedUntil: 9_999_999,
    });
  });
});
