import type { MachineAccountEntry, MachineVendorAccounts } from '@cairn/shared';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import {
  cleanupRemovedAccountRoutingState,
  MAX_ACCOUNT_SWITCHES_PER_TURN,
  normalizeRateLimitSignature,
  recordTurnAccountFailure,
  recordTurnAccountSwitchCommit,
  recordVendorRateLimitFailure,
  revalidateSwitchDestination,
  VENDOR_CIRCUIT_BREAKER_WINDOW_MS,
  vendorCircuitBreakerOpenUntil,
} from '../src/accounts/providers/account-circuit-breaker.js';
import { openDbWithHandle } from '../src/db/client.js';
import { machine, session, team } from '../src/db/schema.js';
import {
  acquireAccountDispatchReservation,
  collectSharedInFlightByAccountId,
  pacedRemainingEffectiveCapacity,
  pruneAccountRoutingCursors,
  WORKER_RESERVE_THRESHOLD_PERCENT,
} from '../src/machines/account-pool-routing.js';
import {
  chooseRunnerVendorAccount,
  resolveNextRunnerVendorAccount,
} from '../src/machines/runner-account-eligibility.js';

const NOW = 1_750_000_000_000;

function makeAccount(
  id: string,
  overrides: Partial<MachineAccountEntry> = {},
): MachineAccountEntry {
  return {
    id,
    label: id,
    state: 'signed-in',
    paused: false,
    weight: 1,
    ...overrides,
  };
}

function makeUsage(windows: ReadonlyArray<{ id: string; usedPercent: number }>) {
  return {
    updatedAt: NOW - 10_000,
    windows: windows.map((w) => ({
      name: w.id,
      id: w.id,
      usedPercent: w.usedPercent,
      resetsAt: new Date(NOW + 3_600_000).toISOString(),
    })),
  };
}

describe('weighted SWRR routing, stickiness, and coordinator headroom reserve', () => {
  test('distributes opening picks by numeric weight without reading plan labels', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { weight: 5, plan: 'Free' }),
        makeAccount('a2', { weight: 1, plan: 'Ultra' }),
      ],
    };
    const picks: string[] = [];
    const inFlight = new Map<string, number>();
    for (let i = 0; i < 6; i += 1) {
      const chosen = chooseRunnerVendorAccount(pool, {
        now: NOW,
        scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
        role: 'worker',
        machineId: 'm-swrr',
        inFlightByAccountId: inFlight,
      });
      const id = chosen?.id ?? 'none';
      picks.push(id);
      inFlight.set(id, (inFlight.get(id) ?? 0) + 1);
    }
    expect(picks.filter((id) => id === 'a1')).toHaveLength(5);
    expect(picks.filter((id) => id === 'a2')).toHaveLength(1);
  });

  test('applies live in-flight session penalty to prevent thundering herd', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [makeAccount('a1', { weight: 1 }), makeAccount('a2', { weight: 1 })],
    };
    const inFlight = new Map<string, number>([['a1', 3]]);
    const chosen = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: { vendor: 'codex', model: 'gpt-5' },
      role: 'worker',
      machineId: 'm-herd',
      inFlightByAccountId: inFlight,
    });
    expect(chosen?.id).toBe('a2');
  });

  test('enforces 85% coordinator headroom reserve for workers while allowing coordinator up to 95%/100%', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { usage: makeUsage([{ id: '5h', usedPercent: 90 }]) }),
        makeAccount('a2', { usage: makeUsage([{ id: '5h', usedPercent: 20 }]) }),
      ],
    };
    const workerPick = chooseRunnerVendorAccount(pool, {
      boundAccountId: 'a1',
      now: NOW,
      scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
      role: 'worker',
      machineId: 'm-reserve',
    });
    expect(workerPick?.id).toBe('a2');

    const coordPick = chooseRunnerVendorAccount(pool, {
      boundAccountId: 'a1',
      now: NOW,
      scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
      role: 'coordinator',
      machineId: 'm-reserve',
    });
    expect(coordPick?.id).toBe('a1');

    const noSparePool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { usage: makeUsage([{ id: '5h', usedPercent: 90 }]) }),
        makeAccount('a2', { paused: true, usage: makeUsage([{ id: '5h', usedPercent: 10 }]) }),
      ],
    };
    const workerFallback = chooseRunnerVendorAccount(noSparePool, {
      boundAccountId: 'a1',
      now: NOW,
      scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
      role: 'worker',
      machineId: 'm-reserve',
    });
    expect(workerFallback?.id).toBe('a1');
  });

  test('isolates dual quota groups (gemini vs 3p) and respects paused sibling negative control', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', {
          weight: 3,
          usage: makeUsage([
            { id: 'gemini-5h', usedPercent: 10 },
            { id: '3p-5h', usedPercent: 100 },
          ]),
        }),
        makeAccount('a2', {
          weight: 1,
          paused: true,
          usage: makeUsage([
            { id: 'gemini-5h', usedPercent: 0 },
            { id: '3p-5h', usedPercent: 0 },
          ]),
        }),
        makeAccount('a3', {
          weight: 1,
          usage: makeUsage([
            { id: 'gemini-5h', usedPercent: 100 },
            { id: '3p-5h', usedPercent: 15 },
          ]),
        }),
      ],
    };
    const geminiPick = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: { vendor: 'antigravity', model: 'gemini-4-hydrogen' },
      role: 'worker',
      machineId: 'm-dual',
    });
    const thirdPartyPick = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: { vendor: 'antigravity', model: 'claude-sonnet-4-6' },
      role: 'worker',
      machineId: 'm-dual',
    });
    expect(geminiPick?.id).toBe('a1');
    expect(thirdPartyPick?.id).toBe('a3');
  });
});

describe('anti-ping-pong, 30s vendor circuit breaker, CAS validation, and removal cleanup', () => {
  test('enforces MAX_ACCOUNT_SWITCHES_PER_TURN = 2 and never bounces back to tried accounts', () => {
    const pool: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [makeAccount('a1'), makeAccount('a2'), makeAccount('a3'), makeAccount('a4')],
    };
    const scope = { vendor: 'claude' as const, model: 'claude-sonnet-4-6' };
    const turnKey = 'sess-turn-1';

    const f1 = recordTurnAccountFailure(turnKey, 'a1');
    expect(f1.capReached).toBe(false);
    const n1 = resolveNextRunnerVendorAccount(pool, 'a1', NOW, scope, {
      excludeAccountIds: f1.triedAccountIds,
    });
    expect(n1?.id).toBe('a2');
    recordTurnAccountSwitchCommit(turnKey, 'a2');

    const f2 = recordTurnAccountFailure(turnKey, 'a2');
    expect(f2.capReached).toBe(false);
    const n2 = resolveNextRunnerVendorAccount(pool, 'a2', NOW, scope, {
      excludeAccountIds: f2.triedAccountIds,
    });
    expect(n2?.id).toBe('a3');
    expect(n2?.id).not.toBe('a1');
    recordTurnAccountSwitchCommit(turnKey, 'a3');

    const f3 = recordTurnAccountFailure(turnKey, 'a3');
    expect(f3.switchCount).toBe(MAX_ACCOUNT_SWITCHES_PER_TURN);
    expect(f3.capReached).toBe(true);
  });

  test('trips 30s vendor circuit breaker when >= 2 distinct accounts hit identical rate-limit within 30s', () => {
    const err = { code: 'rate_limit_exceeded', message: '429 Too Many Requests' };
    const first = recordVendorRateLimitFailure({
      teamId: 't1',
      vendor: 'antigravity',
      model: 'gemini-4-hydrogen',
      accountId: 'a1',
      errorPayload: err,
      now: NOW,
    });
    expect(first.tripped).toBe(false);

    const sameAccountAgain = recordVendorRateLimitFailure({
      teamId: 't1',
      vendor: 'antigravity',
      model: 'gemini-4-hydrogen',
      accountId: 'a1',
      errorPayload: err,
      now: NOW + 5_000,
    });
    expect(sameAccountAgain.tripped).toBe(false);

    const secondAccount = recordVendorRateLimitFailure({
      teamId: 't1',
      vendor: 'antigravity',
      model: 'gemini-4-hydrogen',
      accountId: 'a2',
      errorPayload: err,
      now: NOW + 10_000,
    });
    expect(secondAccount.tripped).toBe(true);
    expect(secondAccount.openUntil).toBe(NOW + 10_000 + VENDOR_CIRCUIT_BREAKER_WINDOW_MS);

    expect(
      vendorCircuitBreakerOpenUntil({
        teamId: 't1',
        vendor: 'antigravity',
        model: 'claude-sonnet-4-6',
        now: NOW + 11_000,
      }),
    ).toBeNull();

    expect(
      vendorCircuitBreakerOpenUntil({
        teamId: 't1',
        vendor: 'antigravity',
        model: 'gemini-4-hydrogen',
        now: NOW + 10_000 + VENDOR_CIRCUIT_BREAKER_WINDOW_MS + 1,
      }),
    ).toBeNull();
  });

  test('does not trip 30s vendor circuit breaker on per-account personal quota exhaustion across distinct accounts', () => {
    const first = recordVendorRateLimitFailure({
      teamId: 't-quota',
      vendor: 'antigravity',
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'a1',
      errorPayload: {
        failure: 'quota',
        reason:
          '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m49s.',
      },
      now: NOW,
    });
    expect(first.tripped).toBe(false);
    expect(first.openUntil).toBeNull();

    const second = recordVendorRateLimitFailure({
      teamId: 't-quota',
      vendor: 'antigravity',
      model: 'gemini-pro-orchestrator-neon',
      accountId: 'a2',
      errorPayload: {
        failure: 'rate_limited',
        reason:
          '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 2h46m49s.',
      },
      now: NOW + 5_000,
    });
    expect(second.tripped).toBe(false);
    expect(second.openUntil).toBeNull();
    expect(
      vendorCircuitBreakerOpenUntil({
        teamId: 't-quota',
        vendor: 'antigravity',
        model: 'gemini-pro-orchestrator-neon',
        now: NOW + 6_000,
      }),
    ).toBeNull();
  });

  test('reads OAR failure and reason fields into rate-limit signature instead of collapsing distinct non-quota errors', () => {
    const errA = { failure: 'rate_limited', reason: 'RPM burst limit on tier A' };
    const errB = { failure: 'rate_limited', reason: 'Concurrent stream cap reached' };
    expect(normalizeRateLimitSignature(errA)).not.toBe(normalizeRateLimitSignature(errB));

    const first = recordVendorRateLimitFailure({
      teamId: 't-sig',
      vendor: 'antigravity',
      model: 'gemini-4-hydrogen',
      accountId: 'a1',
      errorPayload: errA,
      now: NOW,
    });
    const second = recordVendorRateLimitFailure({
      teamId: 't-sig',
      vendor: 'antigravity',
      model: 'gemini-4-hydrogen',
      accountId: 'a2',
      errorPayload: errB,
      now: NOW + 2_000,
    });
    expect(first.tripped).toBe(false);
    expect(second.tripped).toBe(false);

    const overloaded = { failure: 'rate_limited', reason: '529 Overloaded' };
    const ov1 = recordVendorRateLimitFailure({
      teamId: 't-sig',
      vendor: 'antigravity',
      model: 'gemini-4-hydrogen',
      accountId: 'a1',
      errorPayload: overloaded,
      now: NOW + 3_000,
    });
    const ov2 = recordVendorRateLimitFailure({
      teamId: 't-sig',
      vendor: 'antigravity',
      model: 'gemini-4-hydrogen',
      accountId: 'a2',
      errorPayload: overloaded,
      now: NOW + 4_000,
    });
    expect(ov1.tripped).toBe(false);
    expect(ov2.tripped).toBe(true);
    expect(ov2.openUntil).toBe(NOW + 4_000 + VENDOR_CIRCUIT_BREAKER_WINDOW_MS);
  });

  test('CAS re-validation rejects paused, removed, suspended, expired, and seq races and cleans up removed accounts', () => {
    const db = openDbWithHandle(':memory:').db;
    db.insert(team)
      .values({
        id: 't1',
        name: 'Team 1',
        createdAt: NOW,
        plan: 'free',
        avatarStyle: 'notionist',
        automaticAccountSwitching: true,
      })
      .run();

    const setAccounts = (accounts: MachineAccountEntry[]) => {
      const capabilities = {
        mcpServers: [],
        skills: [],
        accounts: {
          claude: {
            activeAccountId: accounts[0]?.id ?? null,
            routingMode: 'balanced' as const,
            accounts,
          },
        },
      };
      db.insert(machine)
        .values({
          id: 'm1',
          teamId: 't1',
          name: 'Runner 1',
          online: true,
          capabilities,
        })
        .onConflictDoUpdate({
          target: machine.id,
          set: { capabilities },
        })
        .run();
    };

    const scope = { vendor: 'claude' as const, model: 'claude-sonnet-4-6' };
    const check = (
      accountId: string,
      extra: Partial<{
        baselineSettingDisableSeq: number;
        currentSettingDisableSeq: number;
        baselineManualSelectionSeq: number;
        currentManualSelectionSeq: number;
      }> = {},
    ) =>
      revalidateSwitchDestination({
        db,
        machineId: 'm1',
        vendor: 'claude',
        accountId,
        now: NOW,
        scope,
        isAutomaticSwitchingEnabled: true,
        baselineSettingDisableSeq: extra.baselineSettingDisableSeq ?? 0,
        currentSettingDisableSeq: extra.currentSettingDisableSeq ?? 0,
        baselineManualSelectionSeq: extra.baselineManualSelectionSeq ?? 0,
        currentManualSelectionSeq: extra.currentManualSelectionSeq ?? 0,
      });

    setAccounts([makeAccount('a1'), makeAccount('a2')]);
    expect(check('a2').ok).toBe(true);

    setAccounts([makeAccount('a1'), makeAccount('a2', { paused: true })]);
    expect(check('a2')).toEqual({ ok: false, reason: 'account-paused' });

    setAccounts([makeAccount('a1'), makeAccount('a2', { state: 'suspended' })]);
    expect(check('a2')).toEqual({ ok: false, reason: 'account-unavailable' });

    setAccounts([makeAccount('a1'), makeAccount('a2', { state: 'expired' })]);
    expect(check('a2')).toEqual({ ok: false, reason: 'account-unavailable' });

    setAccounts([makeAccount('a1')]);
    expect(check('a2')).toEqual({ ok: false, reason: 'account-removed' });
    expect(check('a1', { baselineManualSelectionSeq: 1, currentManualSelectionSeq: 2 })).toEqual({
      ok: false,
      reason: 'owner-changed-selection',
    });
    expect(check('a1', { baselineSettingDisableSeq: 1, currentSettingDisableSeq: 2 })).toEqual({
      ok: false,
      reason: 'setting-disabled',
    });

    db.insert(session)
      .values({
        id: 's1',
        teamId: 't1',
        machineId: 'm1',
        kind: 'worker',
        runtime: 'claude',
        status: 'warm_idle',
        runEpoch: 1,
        epochCursors: {},
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();

    const metaBySession = new Map<string, Record<string, unknown>>([
      ['s1', { accountId: 'a2', model: 'claude-sonnet-4-6' }],
    ]);
    const fakeStore = {
      readSessionMetadata: (id: string) => metaBySession.get(id) ?? null,
      writeSessionMetadata: (id: string, meta: Record<string, unknown>) => {
        metaBySession.set(id, meta);
      },
    };
    const cleared = cleanupRemovedAccountRoutingState({
      db,
      store: fakeStore as never,
      teamId: 't1',
      machineId: 'm1',
      vendor: 'claude',
      accountId: 'a2',
    });
    expect(cleared).toBe(1);
    expect(metaBySession.get('s1')?.accountId).toBeUndefined();
    expect(metaBySession.get('s1')?.model).toBe('claude-sonnet-4-6');
  });

  test('deterministic seeded fast-check interleaving preserves routing invariants', () => {
    const accountArb = fc.record({
      id: fc.constantFrom('a1', 'a2', 'a3', 'a4'),
      weight: fc.integer({ min: 1, max: 10 }),
      paused: fc.boolean(),
      usedPercent: fc.integer({ min: 0, max: 100 }),
      state: fc.constantFrom<'signed-in' | 'suspended' | 'expired'>(
        'signed-in',
        'suspended',
        'expired',
      ),
    });

    fc.assert(
      fc.property(
        fc.array(accountArb, { minLength: 1, maxLength: 4 }),
        fc.constantFrom<'manual' | 'balanced'>('manual', 'balanced'),
        fc.constantFrom<'worker' | 'coordinator'>('worker', 'coordinator'),
        fc.array(fc.constantFrom('open', 'switch', 'prune'), { minLength: 1, maxLength: 8 }),
        (rawAccounts, routingMode, role, ops) => {
          const fcMachineId = `m-fc-${Math.random()}`;
          const deduped = new Map<string, MachineAccountEntry>();
          for (const a of rawAccounts) {
            deduped.set(
              a.id,
              makeAccount(a.id, {
                weight: a.weight,
                paused: a.paused,
                state: a.state,
                usage: makeUsage([{ id: '5h', usedPercent: a.usedPercent }]),
              }),
            );
          }
          const accounts = [...deduped.values()];
          const pool: MachineVendorAccounts = {
            activeAccountId: accounts[0]?.id ?? null,
            routingMode,
            accounts,
          };
          const scope = { vendor: 'claude' as const, model: 'claude-sonnet-4-6' };
          const healthySpares = accounts.filter(
            (a) =>
              !a.paused &&
              a.state === 'signed-in' &&
              (a.usage?.windows[0]?.usedPercent ?? 0) < WORKER_RESERVE_THRESHOLD_PERCENT,
          );

          for (const op of ops) {
            if (op === 'prune') {
              pruneAccountRoutingCursors(fcMachineId, 'claude', 'a1');
              continue;
            }
            if (op === 'open') {
              const picked = chooseRunnerVendorAccount(pool, {
                now: NOW,
                scope,
                role,
                machineId: fcMachineId,
              });
              if (picked !== null) {
                if (picked.paused) {
                  expect(picked.id).toBe(pool.activeAccountId);
                  expect(healthySpares).toHaveLength(0);
                }
                expect(picked.state).toBe('signed-in');
                const used = picked.usage?.windows[0]?.usedPercent ?? 0;
                expect(used).toBeLessThan(100);
                if (role === 'worker' && healthySpares.length > 0) {
                  expect(used).toBeLessThan(WORKER_RESERVE_THRESHOLD_PERCENT);
                }
              }
            } else {
              const excluded = new Set(['a1']);
              const next = resolveNextRunnerVendorAccount(pool, 'a1', NOW, scope, {
                role,
                machineId: fcMachineId,
                excludeAccountIds: excluded,
              });
              if (next !== null) {
                expect(next.id).not.toBe('a1');
                expect(next.paused).toBe(false);
                expect(next.state).toBe('signed-in');
              }
            }
          }
        },
      ),
      { seed: 7676, numRuns: 100 },
    );
  });
});

describe('pacedRemainingEffectiveCapacity', () => {
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;

  test('classifies weekly windows by durationMs >= 24h, window id/name pattern, or unknown duration > 12h', () => {
    const byDuration = pacedRemainingEffectiveCapacity(
      makeAccount('w-dur', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'primary',
              name: 'Primary',
              usedPercent: 40,
              durationMs: 7 * DAY,
              resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    const byShortDuration = pacedRemainingEffectiveCapacity(
      makeAccount('s-dur', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'primary',
              name: 'Primary',
              usedPercent: 40,
              durationMs: 5 * HOUR,
              resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    expect(byDuration).toBeGreaterThan(byShortDuration);

    const byId = pacedRemainingEffectiveCapacity(
      makeAccount('w-id', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'weekly_quota',
              name: 'Quota',
              usedPercent: 40,
              resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    expect(byId).toBeCloseTo(byDuration, 6);

    const byLongRemaining = pacedRemainingEffectiveCapacity(
      makeAccount('w-rem', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'primary',
              name: 'Quota',
              usedPercent: 40,
              resetsAt: new Date(NOW + 4 * DAY).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    const explicitShortWithLongReset = pacedRemainingEffectiveCapacity(
      makeAccount('s-explicit', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'primary',
              name: 'Quota',
              usedPercent: 40,
              durationMs: 5 * HOUR,
              resetsAt: new Date(NOW + 4 * DAY).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    expect(byLongRemaining).not.toBeCloseTo(explicitShortWithLongReset, 3);
  });

  test('skips expired windows, retains undated windows, and aggregates multiple weekly and short windows', () => {
    const expiredSkipped = pacedRemainingEffectiveCapacity(
      makeAccount('exp', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'weekly',
              name: 'Weekly',
              usedPercent: 95,
              durationMs: 7 * DAY,
              resetsAt: new Date(NOW - 1000).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    const baseline = pacedRemainingEffectiveCapacity(makeAccount('base'), NOW);
    expect(expiredSkipped).toBe(baseline);

    const undatedRetained = pacedRemainingEffectiveCapacity(
      makeAccount('undated', {
        usage: {
          updatedAt: NOW,
          windows: [{ id: 'weekly', name: 'Weekly', usedPercent: 50 }],
        },
      }),
      NOW,
    );
    expect(undatedRetained).toBeLessThan(baseline);

    const multiWeekly = pacedRemainingEffectiveCapacity(
      makeAccount('multi-w', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'w1',
              name: 'Weekly A',
              usedPercent: 20,
              durationMs: 7 * DAY,
              resetsAt: new Date(NOW + 6 * DAY).toISOString(),
            },
            {
              id: 'w2',
              name: 'Weekly B',
              usedPercent: 60,
              durationMs: 7 * DAY,
              resetsAt: new Date(NOW + 1 * DAY).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    const worstWeeklyOnly = pacedRemainingEffectiveCapacity(
      makeAccount('worst-w', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'w2',
              name: 'Weekly B',
              usedPercent: 60,
              durationMs: 7 * DAY,
              resetsAt: new Date(NOW + 1 * DAY).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    expect(multiWeekly).toBeCloseTo(worstWeeklyOnly, 6);

    const multiShort = pacedRemainingEffectiveCapacity(
      makeAccount('multi-s', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 's1',
              name: '5h A',
              usedPercent: 30,
              durationMs: 5 * HOUR,
              resetsAt: new Date(NOW + 4 * HOUR).toISOString(),
            },
            {
              id: 's2',
              name: '5h B',
              usedPercent: 70,
              durationMs: 5 * HOUR,
              resetsAt: new Date(NOW + 1 * HOUR).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    const worstShortOnly = pacedRemainingEffectiveCapacity(
      makeAccount('worst-s', {
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 's2',
              name: '5h B',
              usedPercent: 70,
              durationMs: 5 * HOUR,
              resetsAt: new Date(NOW + 1 * HOUR).toISOString(),
            },
          ],
        },
      }),
      NOW,
    );
    expect(multiShort).toBeCloseTo(worstShortOnly, 6);
  });

  test('scoped dispatch reservations handle partial TTL expiry, multi-entry release, idempotency, and undefined store', () => {
    const { db } = openDbWithHandle(':memory:');
    db.insert(team)
      .values({
        id: 'team-resv',
        name: 'Team Resv',
        createdAt: NOW,
        plan: 'free',
        avatarStyle: 'notionist',
        automaticAccountSwitching: true,
      })
      .run();
    db.insert(machine)
      .values({ id: 'mach-resv', teamId: 'team-resv', name: 'Runner', online: true })
      .run();
    db.insert(session)
      .values([
        {
          id: 'sess-w',
          teamId: 'team-resv',
          machineId: 'mach-resv',
          kind: 'worker',
          runtime: 'antigravity',
          status: 'active',
          runEpoch: 1,
          epochCursors: {},
          createdAt: NOW,
          updatedAt: NOW,
        },
        {
          id: 'sess-c',
          teamId: 'team-resv',
          machineId: 'mach-resv',
          kind: 'coordinator',
          runtime: 'antigravity',
          status: 'opening',
          runEpoch: 1,
          epochCursors: {},
          createdAt: NOW,
          updatedAt: NOW,
        },
      ])
      .run();

    const store = { readSessionMetadata: () => ({ accountId: 'acct-resv' }) };
    const r1 = acquireAccountDispatchReservation({
      teamId: 'team-resv',
      machineId: 'mach-resv',
      vendor: 'antigravity',
      accountId: 'acct-resv',
      now: NOW,
    });
    const r2 = acquireAccountDispatchReservation({
      teamId: 'team-resv',
      machineId: 'mach-resv',
      vendor: 'antigravity',
      accountId: 'acct-resv',
      now: NOW + 3_000,
    });
    const r3 = acquireAccountDispatchReservation({
      teamId: 'team-resv',
      machineId: 'mach-resv',
      vendor: 'antigravity',
      accountId: 'acct-resv',
      now: NOW + 4_000,
    });
    const count = (at: number, withStore = false) =>
      collectSharedInFlightByAccountId(db, withStore ? store : undefined, {
        teamId: 'team-resv',
        machineId: 'mach-resv',
        runtime: 'antigravity',
        vendor: 'antigravity',
        now: at,
      }).get('acct-resv');
    try {
      expect(count(NOW + 4_000, true)).toBe(5);
      expect(count(NOW + 4_000, false)).toBe(3);
      r2();
      r2();
      expect(count(NOW + 4_000, false)).toBe(2);
      // At NOW + 5_000, r1 reached expiresAt and is pruned while r3 remains alive
      expect(count(NOW + 5_000, false)).toBe(1);
      r1();
      expect(count(NOW + 5_000, false)).toBe(1);
      r3();
      expect(count(NOW + 5_000, false)).toBeUndefined();
      // DB sessions are still counted even after all reservations are released
      expect(count(NOW + 5_000, true)).toBe(2);
    } finally {
      r1();
      r2();
      r3();
    }
  });
});
