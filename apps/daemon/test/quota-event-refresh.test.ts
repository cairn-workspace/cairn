import type { AccountState, MachineAccountUsageWindow } from '@cairn/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { ProgressiveVendorCache } from '../src/engine/oar/runner-accounts/progressive-cache.js';
import { EventQuotaRefresher } from '../src/engine/oar/runner-accounts/quota-event-refresh.js';
import { QuotaRateLimitTracker } from '../src/engine/oar/runner-accounts/quota-refresh-policy.js';
import {
  type ProbedUsageRecord,
  RUNNER_ACCOUNT_VENDORS,
  type RunnerAccountRuntime,
  type RunnerAccountVendor,
  type StoredAccountMeta,
  type StoredVendorState,
} from '../src/engine/oar/runner-accounts/types.js';
import {
  mergeObservedUsageWindows,
  normalizeUsageWindows,
} from '../src/engine/oar/runner-accounts/usage-record.js';

const T0 = 1_800_000_000_000;

type UsageFn = (inst: unknown, opts?: unknown) => Promise<unknown>;

interface Harness {
  refresher: EventQuotaRefresher;
  vendors: Partial<Record<RunnerAccountVendor, StoredVendorState>>;
  accountState: Record<string, AccountState | undefined>;
  lastProbedUsage: Map<string, ProbedUsageRecord>;
  lastProbedStates: Map<string, AccountState>;
  rateLimitTracker: QuotaRateLimitTracker;
  progressive: ProgressiveVendorCache;
  notifyObserved: ReturnType<typeof vi.fn>;
  listModels: ReturnType<typeof vi.fn>;
  login: ReturnType<typeof vi.fn>;
  setClock: (ms: number) => void;
  advance: (ms: number) => Promise<void>;
}

function makeMeta(id: string, overrides: Partial<StoredAccountMeta> = {}): StoredAccountMeta {
  return { id, label: id, paused: false, lastIdentity: `${id}@example.com`, ...overrides };
}

function seedProgressive(
  progressive: ProgressiveVendorCache,
  ids: readonly string[],
  withUsage: boolean,
): void {
  progressive.record('antigravity', {
    activeAccountId: ids[0] ?? null,
    canSignIn: false,
    accounts: ids.map((id) => ({
      id,
      label: id,
      state: 'signed-in',
      paused: false,
      ...(withUsage
        ? {
            usage: {
              updatedAt: T0 - 60_000,
              windows: [
                {
                  id: 'gemini-5h',
                  name: 'gemini-5h',
                  usedPercent: 40,
                  scope: { kind: 'models' as const, name: 'Gemini' },
                  resetsAt: new Date(T0 + 3_600_000).toISOString(),
                },
              ],
            },
          }
        : {}),
    })),
  });
}

function createHarness(options: {
  readonly accountIds: readonly string[];
  readonly accountUsage: UsageFn;
  readonly maxConcurrency?: number;
  readonly usageProbeTimeoutMs?: number;
  readonly seedCached?: boolean;
}): Harness {
  const clockRef = { now: T0 };
  const vendors: Harness['vendors'] = {
    antigravity: {
      activeAccountId: options.accountIds[0] ?? null,
      order: [...options.accountIds],
      accounts: Object.fromEntries(options.accountIds.map((id) => [id, makeMeta(id)])),
    },
  };
  const accountState: Harness['accountState'] = Object.fromEntries(
    options.accountIds.map((id) => [id, 'signed-in' as AccountState]),
  );
  const lastProbedUsage = new Map<string, ProbedUsageRecord>();
  const lastProbedStates = new Map<string, AccountState>();
  const rateLimitTracker = new QuotaRateLimitTracker();
  const progressive = new ProgressiveVendorCache(() => {});
  seedProgressive(progressive, options.accountIds, options.seedCached !== false);

  if (options.seedCached !== false) {
    for (const id of options.accountIds) {
      const key = `antigravity:${id}`;
      const windows = [
        {
          id: 'gemini-5h',
          name: 'gemini-5h',
          usedPercent: 40,
          scope: { kind: 'models' as const, name: 'Gemini' },
          resetsAt: new Date(T0 + 3_600_000).toISOString(),
        },
      ];
      lastProbedUsage.set(key, {
        fingerprint: `seed-${id}`,
        usage: { windows, updatedAt: T0 - 60_000 },
        lastObservedAt: T0 - 50_000,
      });
      lastProbedStates.set(key, 'signed-in');
    }
  }

  const listModels = vi.fn(async () => ({ kind: 'ok', models: [] }));
  const login = vi.fn(async () => ({ kind: 'ok' }));
  const notifyObserved = vi.fn();
  const runtime = {
    installation: vi.fn(async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/agy',
      version: '1.6.4',
    })),
    accountUsage: vi.fn(options.accountUsage),
    listModels,
    login,
  } as never;

  const runtimes = Object.fromEntries(
    RUNNER_ACCOUNT_VENDORS.map((v): [RunnerAccountVendor, RunnerAccountRuntime] => [
      v,
      v === 'antigravity' ? runtime : { installation: async () => ({ kind: 'not_found' }) },
    ]),
  ) as Record<RunnerAccountVendor, RunnerAccountRuntime>;

  const refresher = new EventQuotaRefresher({
    now: () => clockRef.now,
    probeTimeoutMs: 2_000,
    usageProbeTimeoutMs: options.usageProbeTimeoutMs ?? 2_000,
    runtimes,
    vendors: () => vendors as Record<RunnerAccountVendor, StoredVendorState>,
    lastProbedStates,
    lastProbedUsage,
    rateLimitTracker,
    progressive,
    accountCliEnv: (_v, id) => ({ HOME: `/tmp/home-${id}` }),
    cachedAccountState: (_v, id) => accountState[id],
    notifyObserved,
    ...(options.maxConcurrency !== undefined ? { maxConcurrency: options.maxConcurrency } : {}),
  });

  return {
    refresher,
    vendors,
    accountState,
    lastProbedUsage,
    lastProbedStates,
    rateLimitTracker,
    progressive,
    notifyObserved,
    listModels,
    login,
    setClock: (ms) => {
      clockRef.now = ms;
    },
    advance: async (ms) => {
      clockRef.now += ms;
      await vi.advanceTimersByTimeAsync(ms);
    },
  };
}

function cachedPercents(h: Harness, id: string): Record<string, number> {
  const snap = h.progressive.snapshot().antigravity?.accounts.find((a) => a.id === id);
  return Object.fromEntries(
    (snap?.usage?.windows ?? []).map((w) => [w.id ?? w.name, w.usedPercent]),
  );
}

describe('EventQuotaRefresher narrow event gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('skips untracked, non-active states, unknown, and disabled vendors cleanly', async () => {
    const h = createHarness({
      accountIds: ['a1', 'a2', 'a3', 'a4'],
      accountUsage: async () => ({ kind: 'available', rateLimited: false, windows: [] }),
    });
    h.accountState.a2 = 'signed-out';
    h.accountState.a3 = 'suspended';
    h.accountState.a4 = 'unknown';

    const res = h.refresher.ensureFresh({
      trigger: 'panel_open',
      accountIds: ['a1', 'a1', 'missing', 'a2', 'a3', 'a4'],
    });
    expect(res.scheduled).toEqual(['a1']);
    expect(res.skipped['antigravity:missing']).toBe('untracked-account');
    expect(res.skipped['antigravity:a2']).toBe('ineligible-state');
    expect(res.skipped['antigravity:a3']).toBe('ineligible-state');
    expect(res.skipped['antigravity:a4']).toBe('ineligible-state');

    await h.refresher.whenIdle();
    await h.refresher.ensureFresh({ vendor: 'claude', trigger: 'panel_open' });
    await h.refresher.whenIdle();
    h.refresher.dispose();
  });

  test('never calls listModels or login, and default maxConcurrency is bounded at 4', async () => {
    let active = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const ids = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6'];
    const h = createHarness({
      accountIds: ids,
      accountUsage: async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise<void>((resolve) => {
          releases.push(() => {
            active -= 1;
            resolve();
          });
        });
        return { kind: 'available', rateLimited: false, windows: [] };
      },
    });

    h.refresher.ensureFresh({ trigger: 'panel_open' });
    await vi.waitFor(() => expect(releases.length).toBe(4));
    expect(peak).toBe(4);

    const drainBatch = () => {
      for (const releaseOne of releases.splice(0)) {
        releaseOne();
      }
    };
    for (let wave = 0; wave < 6; wave += 1) {
      drainBatch();
      await h.advance(50);
    }
    await h.refresher.whenIdle();
    expect(peak).toBe(4);
    expect(h.listModels).not.toHaveBeenCalled();
    expect(h.login).not.toHaveBeenCalled();
    h.refresher.dispose();
  });

  test('deduplicates inflight and queued requests and enforces queue-full cap', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ids = Array.from({ length: 25 }, (_, i) => `acct-${i}`);
    const h = createHarness({
      accountIds: ids,
      maxConcurrency: 1,
      accountUsage: async () => {
        await gate;
        return { kind: 'available', rateLimited: false, windows: [] };
      },
    });

    const first = h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['acct-0'] });
    expect(first.scheduled).toEqual(['acct-0']);
    await vi.advanceTimersByTimeAsync(0);

    const second = h.refresher.ensureFresh({ trigger: 'tray_open', accountIds: ['acct-0'] });
    expect(second.scheduled).toEqual([]);
    expect(second.skipped['antigravity:acct-0']).toBe('inflight');

    const others = h.refresher.ensureFresh({
      trigger: 'panel_open',
      accountIds: ids.slice(1),
    });
    // Max 16 queued allowed; remaining overflow skipped as queue-full.
    const scheduledCount = others.scheduled.length;
    expect(scheduledCount).toBeLessThanOrEqual(16);
    expect(others.skipped['antigravity:acct-24']).toBe('queue-full');

    release();
    await h.refresher.whenIdle();
    h.refresher.dispose();
  });

  test('10m success cooldown vs short bounded failure backoff (60s -> 120s -> 240s -> 300s cap)', async () => {
    let mode: 'ok' | 'fail' = 'fail';
    const usageFn = vi.fn(async () => {
      if (mode === 'fail') throw new Error('cli crashed');
      return {
        kind: 'available',
        rateLimited: false,
        windows: [{ id: 'w', name: 'w', usedPercent: 55 }],
      };
    });
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn });

    // Failure #1 at t=0 -> 60s failure backoff (not 10m/30m lockout).
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1);
    expect(h.refresher.getQuotaSync('antigravity', 'a1')).toMatchObject({
      refreshing: false,
      lastError: 'failed',
      nextRetryAt: T0 + 60_000,
    });
    await h.advance(59_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual([]);
    await h.advance(1_001);

    // Failure #2 -> 120s backoff.
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(2);
    await h.advance(121_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(3);

    // Failure #3 -> 240s backoff.
    await h.advance(241_000);
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(4);
    await h.advance(299_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual([]);
    await h.advance(1_001);
    mode = 'ok';
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(5);
    // Success resets failure backoff to the 10m success cooldown.
    const afterSuccess = h.refresher.getQuotaSync('antigravity', 'a1');
    expect(afterSuccess.lastError).toBeUndefined();
    await h.advance(60_001);
    expect(
      h.refresher.ensureFresh({ trigger: 'workbench_visible', accountIds: ['a1'] }).scheduled,
    ).toEqual([]);
    await h.advance(10 * 60_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'workbench_visible', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    h.refresher.dispose();
  });

  test('settled exhausted window reset bypasses 10m cooldown only after 30s settle buffer', async () => {
    const resetMs = T0 + 120_000;
    const usageFn = vi.fn(async () => ({
      kind: 'available',
      rateLimited: false,
      windows: [
        {
          id: 'gemini-5h',
          name: 'gemini-5h',
          usedPercent: 100,
          scope: { kind: 'models' as const, name: 'Gemini' },
          resetsAt: new Date(resetMs).toISOString(),
        },
      ],
    }));
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn });
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();

    // Before reset: cooldown.
    await h.advance(60_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'workbench_visible', accountIds: ['a1'] }).skipped,
    ).toEqual({
      'antigravity:a1': 'cooldown',
    });
    // Reset just happened (<30s settle): still cooldown.
    await h.advance(60_000 + 10_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'workbench_visible', accountIds: ['a1'] }).skipped,
    ).toEqual({
      'antigravity:a1': 'cooldown',
    });
    // Reset + 31s (still within 10m attempt cooldown): allowed bypass.
    await h.advance(21_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'workbench_visible', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(2);
    h.refresher.dispose();
  });

  test('probe 429 applies backoff via shared tracker, preserves cached bars and account state', async () => {
    let mode: 'ok' | 'rate' = 'ok';
    const usageFn = vi.fn(async () => {
      if (mode === 'rate') {
        const err = Object.assign(new Error('Too Many Requests'), {
          status: 429,
          retryAfter: 20 * 60,
        });
        throw err;
      }
      return {
        kind: 'available',
        rateLimited: false,
        windows: [
          {
            id: 'gemini-5h',
            name: 'gemini-5h',
            usedPercent: 33,
            scope: { kind: 'models' as const, name: 'Gemini' },
            resetsAt: new Date(T0 + 3_600_000).toISOString(),
          },
        ],
      };
    });
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn });
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(cachedPercents(h, 'a1')['gemini-5h']).toBe(33);

    mode = 'rate';
    await h.advance(11 * 60_000);
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    await h.advance(1);

    // Blocked by Retry-After ~20m despite normal 10m cooldown having passed.
    await h.advance(11 * 60_000);
    expect(h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).skipped).toEqual({
      'antigravity:a1': 'backoff',
    });
    expect(cachedPercents(h, 'a1')['gemini-5h']).toBe(33);
    expect(h.lastProbedStates.get('antigravity:a1')).toBe('signed-in');
    expect(h.progressive.snapshot().antigravity?.accounts.find((a) => a.id === 'a1')?.state).toBe(
      'signed-in',
    );

    await h.advance(10 * 60_000);
    mode = 'ok';
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    h.refresher.dispose();
  });

  test('unsupported latches for 30m; reauth_required keeps bars and counts non-rate failure', async () => {
    let kind = 'unsupported';
    const usageFn = vi.fn(async () => {
      if (kind === 'reauth_required') return { kind: 'reauth_required' };
      return { kind, reason: 'version_unsupported' };
    });
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn });
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();

    await h.advance(2 * 60_000);
    expect(h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).skipped).toEqual({
      'antigravity:a1': 'unsupported',
    });

    await h.advance(29 * 60_000);
    kind = 'reauth_required';
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(h.lastProbedStates.get('antigravity:a1')).toBe('signed-in');
    expect(cachedPercents(h, 'a1')['gemini-5h']).toBe(40);

    // reauth_required bumped consecutiveFailures to 1 -> 60s short failure backoff.
    await h.advance(59_000);
    expect(h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).skipped).toEqual({
      'antigravity:a1': 'cooldown',
    });
    await h.advance(2_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    // Now 2 consecutive failures -> 120s failure backoff.
    await h.advance(119_000);
    expect(h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).skipped).toEqual({
      'antigravity:a1': 'cooldown',
    });
    await h.advance(2_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    h.refresher.dispose();
  });

  test('probe timeout retains previous bars and still stamps attempt cooldown', async () => {
    let hang = false;
    const usageFn = vi.fn(async () => {
      if (hang) return await new Promise<never>(() => {});
      return {
        kind: 'available',
        rateLimited: false,
        windows: [{ id: 'w', name: 'w', usedPercent: 61 }],
      };
    });
    const h = createHarness({
      accountIds: ['a1'],
      usageProbeTimeoutMs: 100,
      accountUsage: usageFn,
    });
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(cachedPercents(h, 'a1').w).toBe(61);

    hang = true;
    await h.advance(11 * 60_000);
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.advance(200);
    await h.refresher.whenIdle();
    expect(cachedPercents(h, 'a1').w).toBe(61);
    await h.advance(30_000);
    expect(h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).skipped).toEqual({
      'antigravity:a1': 'cooldown',
    });
    h.refresher.dispose();
  });

  test('never writes back when account deleted or logged out while probe is in flight', async () => {
    let release!: (val: unknown) => void;
    let calls = 0;
    const h = createHarness({
      accountIds: ['a1', 'a2'],
      accountUsage: () => {
        calls += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    });

    // Case 1: deleted mid-flight.
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await vi.waitFor(() => expect(calls).toBe(1));
    if (h.vendors.antigravity) delete h.vendors.antigravity.accounts.a1;
    h.accountState.a1 = undefined;
    release({
      kind: 'available',
      rateLimited: false,
      windows: [{ id: 'w', name: 'w', usedPercent: 99 }],
    });
    await h.refresher.whenIdle();
    expect(cachedPercents(h, 'a1').w).toBeUndefined();

    // Case 2: signed out mid-flight.
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a2'] });
    await vi.waitFor(() => expect(calls).toBe(2));
    h.accountState.a2 = 'signed-out';
    release({
      kind: 'available',
      rateLimited: false,
      windows: [{ id: 'w', name: 'w', usedPercent: 99 }],
    });
    await h.refresher.whenIdle();
    expect(h.lastProbedStates.get('antigravity:a2')).toBe('signed-in');
    expect(cachedPercents(h, 'a2')['gemini-5h']).toBe(40);
    h.refresher.dispose();
  });

  test('when existing progressive entry is found and patchAccount returns false, never falls back to upsertAccount', async () => {
    const h = createHarness({
      accountIds: ['a1'],
      accountUsage: async () => ({
        kind: 'available',
        rateLimited: false,
        windows: [{ id: 'w', name: 'w', usedPercent: 12 }],
      }),
    });
    const patchSpy = vi.spyOn(h.progressive, 'patchAccount').mockReturnValue(false);
    const upsertSpy = vi.spyOn(h.progressive, 'upsertAccount');
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(patchSpy).toHaveBeenCalledTimes(1);
    expect(upsertSpy).not.toHaveBeenCalled();
    h.refresher.dispose();
  });

  test('patching existing progressive entry preserves unrelated fields like limitedUntil', async () => {
    const h = createHarness({
      accountIds: ['a1'],
      accountUsage: async () => ({
        kind: 'available',
        rateLimited: false,
        windows: [{ id: 'w', name: 'w', usedPercent: 22 }],
      }),
    });
    h.progressive.patchAccount('antigravity', 'a1', (e) => ({ ...e, limitedUntil: T0 + 999_999 }));
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    const entry = h.progressive.snapshot().antigravity?.accounts.find((a) => a.id === 'a1');
    expect(entry?.limitedUntil).toBe(T0 + 999_999);
    expect(entry?.usage?.windows[0]?.usedPercent).toBe(22);
    h.refresher.dispose();
  });
  test('strike-1 429 backoff releases immediately at blockedUntil without falling into 10m success cooldown', async () => {
    let mode: 'rate' | 'ok' = 'rate';
    const usageFn = vi.fn(async () => {
      if (mode === 'rate') {
        throw Object.assign(new Error('Too Many Requests'), { status: 429 });
      }
      return {
        kind: 'available',
        rateLimited: false,
        windows: [{ id: 'gemini-5h', name: 'gemini-5h', usedPercent: 25 }],
      };
    });
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn });
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    const duringBackoff = h.refresher.getQuotaSync('antigravity', 'a1');
    expect(duringBackoff.lastError).toBe('rate_limited');
    expect(duringBackoff.nextRetryAt).toBeDefined();
    const blockedUntil = duringBackoff.nextRetryAt!;
    expect(blockedUntil - T0).toBeLessThan(10 * 60_000);

    await h.advance(blockedUntil - T0 + 1);
    const afterBackoff = h.refresher.getQuotaSync('antigravity', 'a1');
    expect(afterBackoff.nextRetryAt).toBeUndefined();

    mode = 'ok';
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(2);
    expect(cachedPercents(h, 'a1')['gemini-5h']).toBe(25);
    h.refresher.dispose();
  });

  test('interactive opens and manual_refresh use 1m cooldown while workbench_visible keeps 10m and 429 backoff stays', async () => {
    const usageFn = vi.fn(async () => ({
      kind: 'available' as const,
      rateLimited: false,
      windows: [{ id: 'w', name: 'w', usedPercent: 40 }],
    }));
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn });

    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1);

    await h.advance(59_000);
    expect(h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).skipped).toEqual({
      'antigravity:a1': 'cooldown',
    });
    expect(h.refresher.ensureFresh({ trigger: 'tray_open', accountIds: ['a1'] }).skipped).toEqual({
      'antigravity:a1': 'cooldown',
    });
    expect(
      h.refresher.ensureFresh({ trigger: 'manual_refresh', accountIds: ['a1'] }).skipped,
    ).toEqual({ 'antigravity:a1': 'cooldown' });

    await h.advance(1_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'workbench_visible', accountIds: ['a1'] }).skipped,
    ).toEqual({ 'antigravity:a1': 'cooldown' });
    expect(
      h.refresher.ensureFresh({ trigger: 'manual_refresh', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(2);

    await h.advance(60_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(3);

    await h.advance(10 * 60_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'workbench_visible', accountIds: ['a1'] }).scheduled,
    ).toEqual(['a1']);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(4);

    h.rateLimitTracker.recordRateLimit('antigravity:a1', T0 + 12 * 60_000, 120_000, () => 0);
    await h.advance(61_000);
    expect(
      h.refresher.ensureFresh({ trigger: 'manual_refresh', accountIds: ['a1'] }).skipped,
    ).toEqual({ 'antigravity:a1': 'backoff' });
    expect(h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] }).skipped).toEqual({
      'antigravity:a1': 'backoff',
    });

    h.refresher.dispose();
  });

  test('non-thrown structured 429 result honors retryAfter duration', async () => {
    const usageFn = vi.fn(async () => ({
      kind: 'unavailable',
      status: 429,
      retryAfter: 18 * 60,
    }));
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn });
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    const sync = h.refresher.getQuotaSync('antigravity', 'a1');
    expect(sync.lastError).toBe('rate_limited');
    expect(sync.nextRetryAt).toBe(T0 + 18 * 60_000);
    h.refresher.dispose();
  });

  test('post-exhaustion tail retry still reschedules after a prior 429 backoff has decayed to blockedUntil 0', async () => {
    const usageFn = vi.fn(async () => ({
      kind: 'available',
      rateLimited: false,
      windows: [{ id: 'gemini-5h', name: 'gemini-5h', usedPercent: 100 }],
    }));
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn });
    h.rateLimitTracker.recordRateLimit('antigravity:a1', T0 - 30 * 60_000, 0, () => 0);
    h.rateLimitTracker.recordRateLimit('antigravity:a1', T0 - 20 * 60_000, 0, () => 0);

    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1);
    expect(h.rateLimitTracker.blockedUntil('antigravity:a1')).toBe(0);

    await h.advance(10_000);
    const rec = h.lastProbedUsage.get('antigravity:a1');
    if (rec) h.lastProbedUsage.set('antigravity:a1', { ...rec, lastObservedAt: T0 + 10_000 });
    h.refresher.scheduleExhaustedRefresh('antigravity', 'a1');

    await h.advance(30_000);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1);

    await h.advance(25_000);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(2);
    h.refresher.dispose();
  });
});

describe('EventQuotaRefresher T3 post-exhaustion debounce and tail refresh', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('coalesces repeated exhaust events into one delayed probe and never loops', async () => {
    const usageFn = vi.fn(async () => ({
      kind: 'available',
      rateLimited: false,
      windows: [{ id: 'w', name: 'w', usedPercent: 5 }],
    }));
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn, seedCached: false });
    h.refresher.scheduleExhaustedRefresh('antigravity', 'a1');
    await h.advance(10_000);
    h.refresher.scheduleExhaustedRefresh('antigravity', 'a1');
    await h.advance(10_000);
    expect(h.refresher.ensureFresh({ trigger: 'exhausted' }).deferred).toEqual(['a1']);
    expect(usageFn).not.toHaveBeenCalled();

    await h.advance(10_000);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1);

    // Timer already consumed; advancing far beyond cooldown with no new observation starts nothing.
    await h.advance(10 * 60_000);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1);
    h.refresher.dispose();
  });

  test('timer firing during an inflight probe is caught by tail refresh after slow probe completes', async () => {
    let release!: (val: unknown) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const usageFn = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
          markStarted();
        }),
    );
    const h = createHarness({
      accountIds: ['a1'],
      usageProbeTimeoutMs: 120_000,
      accountUsage: usageFn,
      seedCached: false,
    });

    // 1. Panel open starts probe #1 at T0 (lastAttemptAt = T0).
    h.refresher.ensureFresh({ trigger: 'panel_open', accountIds: ['a1'] });
    await started;
    expect(usageFn).toHaveBeenCalledTimes(1);

    // 2. At +10s a turn hits quota -> observation recorded after probe started, T3 timer scheduled for +40s.
    await h.advance(10_000);
    h.lastProbedUsage.set('antigravity:a1', {
      fingerprint: 'obs-limited',
      usage: {
        updatedAt: T0 + 10_000,
        windows: [
          {
            id: 'gemini-5h',
            name: 'gemini-5h',
            usedPercent: 100,
            scope: { kind: 'models' as const, name: 'Gemini' },
            resetsAt: new Date(T0 + 3_600_000).toISOString(),
          },
        ],
      },
      lastObservedAt: T0 + 10_000,
      observedWindows: [
        {
          id: 'gemini-5h',
          name: 'gemini-5h',
          usedPercent: 100,
          scope: { kind: 'models' as const, name: 'Gemini' },
          resetsAt: new Date(T0 + 3_600_000).toISOString(),
        },
      ],
    });
    h.lastProbedStates.set('antigravity:a1', 'limited');
    h.refresher.scheduleExhaustedRefresh('antigravity', 'a1');

    // 3. Advance to +45s: T3 timer fired at +40s while probe #1 was still inflight -> dropped with no retry timer.
    await h.advance(35_000);
    expect(usageFn).toHaveBeenCalledTimes(1);

    // 4. Slow probe #1 finishes at +45s with older pre-exhaustion bars -> newer observation wins, and tail timer scheduled.
    release({
      kind: 'available',
      rateLimited: false,
      windows: [
        {
          id: 'gemini-5h',
          name: 'gemini-5h',
          usedPercent: 12,
          scope: { kind: 'models' as const, name: 'Gemini' },
          resetsAt: new Date(T0 + 3_600_000).toISOString(),
        },
      ],
    });
    await h.refresher.whenIdle();
    expect(cachedPercents(h, 'a1')['gemini-5h']).toBe(100);
    expect(h.lastProbedStates.get('antigravity:a1')).toBe('limited');

    // 5. Tail timer fires 30s later (>60s since lastAttemptAt) -> refreshes from probe, getting fresh post-reset bars.
    await h.advance(30_000);
    // Probe #2 resolves immediately with fresh windows.
    release?.({
      kind: 'available',
      rateLimited: false,
      windows: [
        {
          id: 'gemini-5h',
          name: 'gemini-5h',
          usedPercent: 18,
          scope: { kind: 'models' as const, name: 'Gemini' },
          resetsAt: new Date(T0 + 3_600_000).toISOString(),
        },
      ],
    });
    await h.advance(10);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(2);
    expect(cachedPercents(h, 'a1')['gemini-5h']).toBe(18);
    h.refresher.dispose();
  });

  test('exhausted timer inside 60s minimum interval waits until 60s min gap then runs once and stops', async () => {
    const usageFn = vi.fn(async () => ({
      kind: 'available',
      rateLimited: false,
      windows: [{ id: 'w', name: 'w', usedPercent: 10 }],
    }));
    const h = createHarness({ accountIds: ['a1'], accountUsage: usageFn, seedCached: false });
    h.refresher.scheduleExhaustedRefresh('antigravity', 'a1');
    await h.advance(30_000);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1); // Probe #1 started at T0+30s.

    // Exhaustion arrives 5s after probe #1 started (T0+35s) -> timer at T0+65s sees elapsed 35s < 60s.
    await h.advance(5_000);
    h.lastProbedUsage.set('antigravity:a1', {
      fingerprint: 'obs2',
      usage: { updatedAt: T0 + 35_000, windows: [] },
      lastObservedAt: T0 + 35_000,
      observedWindows: [],
    });
    h.refresher.scheduleExhaustedRefresh('antigravity', 'a1');
    await h.advance(30_000); // now T0+65s (elapsed 35s) -> still skipped, one retry scheduled for T0+90.25s
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1);

    await h.advance(20_000); // now T0+85s (elapsed 55s) -> still not due
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(1);

    await h.advance(6_000); // now T0+91s (elapsed 61s > 60s min gap) -> probe #2 runs once
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(2);

    // Retry budget exhausted and no newer observation: advancing 1h causes no extra probes.
    await h.advance(60 * 60_000);
    await h.refresher.whenIdle();
    expect(usageFn).toHaveBeenCalledTimes(2);
    h.refresher.dispose();
  });
});

describe('usage-record normalization and notice merging', () => {
  test('normalizeUsageWindows clamps percents, converts ratios, bounds strings and count', () => {
    const input = [
      { id: '  a  ', usedRatio: 0.625, durationMs: 1000.4 },
      { label: '  b  ', usedPercent: 150 },
      { name: 'c', usedPercent: -5 },
      { name: 'skip-no-pct' },
      { id: 'x'.repeat(90), usedPercent: 12, scope: { kind: 'models', name: 'y'.repeat(90) } },
    ];
    const out = normalizeUsageWindows(input);
    expect(out).toHaveLength(4);
    expect(out[0]).toMatchObject({ id: 'a', name: 'a', usedPercent: 62.5, durationMs: 1000 });
    expect(out[1]).toMatchObject({ name: 'b', usedPercent: 100 });
    expect(out[2]).toMatchObject({ name: 'c', usedPercent: 0 });
    expect(out[3]?.id?.length).toBe(64);
    expect(out[3]?.name.length).toBe(64);
    if (out[3]?.scope && out[3].scope.kind !== 'account') {
      expect(out[3].scope.name.length).toBe(64);
    }

    expect(
      normalizeUsageWindows(Array.from({ length: 30 }, () => ({ usedPercent: 10 }))),
    ).toHaveLength(16);
  });

  const reset5h = new Date(T0 + 3_600_000).toISOString();
  const resetWeekly = new Date(T0 + 3 * 24 * 3_600_000).toISOString();

  const nativeWindows = (): MachineAccountUsageWindow[] => [
    {
      id: 'gemini-5h',
      name: 'gemini-5h',
      durationMs: 5 * 3_600_000,
      scope: { kind: 'models', name: 'Gemini Models' },
      usedPercent: 40,
      resetsAt: reset5h,
    },
    {
      id: 'gemini-weekly',
      name: 'gemini-weekly',
      durationMs: 7 * 24 * 3_600_000,
      scope: { kind: 'models', name: 'Gemini Models' },
      usedPercent: 42,
      resetsAt: resetWeekly,
    },
    {
      id: '3p-5h',
      name: '3p-5h',
      scope: { kind: 'models', name: 'Claude Models' },
      usedPercent: 15,
    },
  ];

  test('5h-group notice folds onto closest matching native bucket only and never taints weekly or sibling group', () => {
    const notice: MachineAccountUsageWindow = {
      id: 'gemini-quota',
      name: 'gemini-quota',
      scope: { kind: 'models', name: 'Gemini Models' },
      usedPercent: 100,
      resetsAt: new Date(Date.parse(reset5h) + 2 * 60_000).toISOString(),
    };
    const merged = mergeObservedUsageWindows(nativeWindows(), [notice]);
    expect(merged).toHaveLength(3);
    expect(merged.some((w) => w.id === 'gemini-quota')).toBe(false);
    expect(merged.find((w) => w.id === 'gemini-5h')).toMatchObject({
      usedPercent: 100,
      durationMs: 5 * 3_600_000,
      resetsAt: notice.resetsAt,
    });
    expect(merged.find((w) => w.id === 'gemini-weekly')).toMatchObject({
      usedPercent: 42,
      resetsAt: resetWeekly,
    });
    expect(merged.find((w) => w.id === '3p-5h')?.usedPercent).toBe(15);
  });

  test('notice without a matching native bucket stays on one stable placeholder row across repeats', () => {
    const notice: MachineAccountUsageWindow = {
      id: 'gemini-quota',
      name: 'gemini-quota',
      scope: { kind: 'models', name: 'Gemini Models' },
      usedPercent: 100,
    };
    const once = mergeObservedUsageWindows(nativeWindows(), [notice]);
    expect(once.filter((w) => w.id === 'gemini-quota')).toHaveLength(1);
    expect(once.find((w) => w.id === 'gemini-5h')?.usedPercent).toBe(40);

    const twice = mergeObservedUsageWindows(once, [notice]);
    expect(twice.filter((w) => w.id === 'gemini-quota')).toHaveLength(1);
  });

  test('native buckets arriving after placeholder remove placeholder only for that same model group', () => {
    const placeholders: MachineAccountUsageWindow[] = [
      {
        id: 'gemini-quota',
        name: 'gemini-quota',
        scope: { kind: 'models', name: 'Gemini Models' },
        usedPercent: 100,
      },
      {
        id: '3p-quota',
        name: '3p-quota',
        scope: { kind: 'models', name: 'Claude Models' },
        usedPercent: 100,
      },
    ];
    const observedNative: MachineAccountUsageWindow[] = [
      {
        id: 'gemini-5h',
        name: 'gemini-5h',
        scope: { kind: 'models', name: 'Gemini Models' },
        usedPercent: 30,
      },
    ];
    const merged = mergeObservedUsageWindows(placeholders, observedNative);
    expect(merged.some((w) => w.id === 'gemini-quota')).toBe(false);
    expect(merged.find((w) => w.id === 'gemini-5h')?.usedPercent).toBe(30);
    expect(merged.some((w) => w.id === '3p-quota')).toBe(true);
  });
});
