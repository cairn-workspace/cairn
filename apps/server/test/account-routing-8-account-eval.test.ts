import type { MachineAccountEntry, MachineVendorAccounts } from '@cairn/shared';
import { effectiveAccountPlanWeight, quotaRenewedSinceHold } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { retireRunnerAccountOnQuota } from '../src/accounts/providers/account-switch-effects.js';
import { machine as machineTable, session as sessionTable } from '../src/db/schema.js';
import {
  acquireAccountDispatchReservation,
  collectSharedInFlightByAccountId,
  pacedRemainingEffectiveCapacity,
} from '../src/machines/account-pool-routing.js';
import {
  chooseRunnerVendorAccount,
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
  resolveNextRunnerVendorAccount,
} from '../src/machines/runner-account-eligibility.js';
import { earliestResumeAt } from '../src/runtime/coordinator/coordinator-account.js';
import { selectAccount } from '../src/runtime/coordinator/oar-coordinator-supervisor/session-lifecycle.js';
import { bootServer, insertMachine } from './helpers.js';

const NOW = Date.parse('2026-12-30T07:05:30.000Z');
const H = 3_600_000;
const D = 24 * H;

function makeAnonymizedAccounts(): MachineAccountEntry[] {
  return [
    {
      id: 'acct_pro_1',
      label: 'pro-1',
      state: 'signed-in',
      plan: 'Google AI Pro',
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            name: 'gemini-weekly',
            id: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 27.5,
            resetsAt: '2027-01-02T13:29:41.000Z',
          },
          {
            name: 'gemini-5h',
            id: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: '2026-12-30T12:05:14.000Z',
          },
          {
            name: '3p-weekly',
            id: '3p-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 40.1,
            resetsAt: '2027-01-02T12:26:06.000Z',
          },
          {
            name: '3p-5h',
            id: '3p-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 0,
          },
        ],
      },
    },
    {
      id: 'acct_pro_stale_hold',
      label: 'pro-2-stale-hold',
      state: 'limited',
      plan: 'Google AI Pro',
      paused: false,
      groupHolds: {
        gemini: {
          limitedUntil: Date.parse('2026-12-31T18:58:51.762Z'),
          cooldownUntil: Date.parse('2026-12-31T18:58:51.762Z'),
          heldAt: Date.parse('2026-12-28T06:42:41.488Z'),
        },
        '3p': {
          limitedUntil: Date.parse('2026-12-31T18:59:13.783Z'),
          heldAt: Date.parse('2026-12-28T09:56:41.901Z'),
        },
      },
      usage: {
        updatedAt: NOW - 15_000,
        windows: [
          {
            name: 'gemini-weekly',
            id: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 76.9,
            resetsAt: '2026-12-31T18:58:52.000Z',
          },
          {
            name: 'gemini-5h',
            id: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: '2026-12-30T12:05:13.000Z',
          },
          {
            name: '3p-weekly',
            id: '3p-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 100,
            resetsAt: '2026-12-31T18:59:13.000Z',
          },
          {
            name: '3p-5h',
            id: '3p-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 0,
          },
        ],
      },
    },
    {
      id: 'acct_pro_3',
      label: 'pro-3',
      state: 'signed-in',
      plan: 'Google AI Pro',
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            name: 'gemini-weekly',
            id: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 98.4,
            resetsAt: '2027-01-04T08:25:14.000Z',
          },
          {
            name: 'gemini-5h',
            id: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 10.5,
            resetsAt: '2026-12-30T11:14:49.000Z',
          },
          {
            name: '3p-weekly',
            id: '3p-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 50,
            resetsAt: '2027-01-04T09:10:30.000Z',
          },
          {
            name: '3p-5h',
            id: '3p-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 0,
          },
        ],
      },
    },
    {
      id: 'acct_pro_4',
      label: 'pro-4',
      state: 'signed-in',
      plan: 'Google AI Pro',
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            name: 'gemini-weekly',
            id: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 13.1,
            resetsAt: '2027-01-02T08:08:15.000Z',
          },
          {
            name: 'gemini-5h',
            id: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: '2026-12-30T12:05:14.000Z',
          },
          {
            name: '3p-weekly',
            id: '3p-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 53.1,
            resetsAt: '2027-01-02T12:31:33.000Z',
          },
          {
            name: '3p-5h',
            id: '3p-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 0,
          },
        ],
      },
    },
    {
      id: 'acct_pro_5',
      label: 'pro-5',
      state: 'signed-in',
      plan: 'Google AI Pro',
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            name: 'gemini-weekly',
            id: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 25.8,
            resetsAt: '2027-01-02T03:05:44.000Z',
          },
          {
            name: 'gemini-5h',
            id: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: '2026-12-30T12:05:26.000Z',
          },
          {
            name: '3p-weekly',
            id: '3p-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 3.8,
            resetsAt: '2027-01-03T09:13:43.000Z',
          },
          {
            name: '3p-5h',
            id: '3p-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 0,
          },
        ],
      },
    },
    {
      id: 'acct_ultra_1',
      label: 'ultra-1',
      state: 'signed-in',
      plan: 'Google AI Ultra',
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            name: 'gemini-weekly',
            id: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 25.7,
            resetsAt: '2027-01-05T11:21:21.000Z',
          },
          {
            name: 'gemini-5h',
            id: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 69.6,
            resetsAt: '2026-12-30T07:18:19.000Z',
          },
          {
            name: '3p-weekly',
            id: '3p-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 9.1,
            resetsAt: '2027-01-06T02:23:18.000Z',
          },
          {
            name: '3p-5h',
            id: '3p-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 18.3,
            resetsAt: '2026-12-30T07:23:18.000Z',
          },
        ],
      },
    },
    {
      id: 'acct_pro_6',
      label: 'pro-6',
      state: 'signed-in',
      plan: 'Google AI Pro',
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            name: 'gemini-weekly',
            id: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 24.9,
            resetsAt: '2027-01-03T12:03:29.000Z',
          },
          {
            name: 'gemini-5h',
            id: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: '2026-12-30T12:05:25.000Z',
          },
          {
            name: '3p-weekly',
            id: '3p-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 50,
            resetsAt: '2027-01-05T06:52:24.000Z',
          },
          {
            name: '3p-5h',
            id: '3p-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 0,
          },
        ],
      },
    },
    {
      id: 'acct_pro_7',
      label: 'pro-7',
      state: 'signed-in',
      plan: 'Google AI Pro',
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            name: 'gemini-weekly',
            id: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 26.4,
            resetsAt: '2027-01-05T06:05:28.000Z',
          },
          {
            name: 'gemini-5h',
            id: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: '2026-12-30T12:05:24.000Z',
          },
          {
            name: '3p-weekly',
            id: '3p-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 50,
            resetsAt: '2027-01-05T08:33:20.000Z',
          },
          {
            name: '3p-5h',
            id: '3p-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Claude and GPT models' },
            usedPercent: 0,
          },
        ],
      },
    },
  ];
}

const geminiScope = { vendor: 'antigravity' as const, model: 'gemini-4-neon' };
const claudeScope = { vendor: 'antigravity' as const, model: 'claude-sonnet-5-5' };

describe('issue #8582: 8-account deterministic routing eval (T1-T9)', () => {
  it('T4: protects Ultra 5h high-watermark (69.6% and 90%) by routing low concurrency to idle Pro accounts', () => {
    for (const ultra5h of [69.6, 90]) {
      const accounts = makeAnonymizedAccounts().map((a) =>
        a.id !== 'acct_ultra_1'
          ? a
          : {
              ...a,
              usage: a.usage
                ? {
                    ...a.usage,
                    windows: a.usage.windows.map((w) =>
                      w.id === 'gemini-5h' ? { ...w, usedPercent: ultra5h } : w,
                    ),
                  }
                : undefined,
            },
      );
      const pool: MachineVendorAccounts = {
        activeAccountId: 'acct_pro_1',
        routingMode: 'balanced',
        accounts,
      };
      const ultra = accounts.find((a) => a.id === 'acct_ultra_1');
      const idlePro = accounts.find((a) => a.id === 'acct_pro_4');
      expect(ultra).toBeDefined();
      expect(idlePro).toBeDefined();
      const ultraScore = pacedRemainingEffectiveCapacity(ultra!, NOW, geminiScope);
      const idleProScore = pacedRemainingEffectiveCapacity(idlePro!, NOW, geminiScope);
      expect(ultraScore).toBeLessThan(idleProScore);
      const firstPick = chooseRunnerVendorAccount(pool, {
        now: NOW,
        scope: geminiScope,
        role: 'worker',
      });
      expect(firstPick?.id).not.toBe('acct_ultra_1');
    }
  });

  it('T7: auto-clears stale groupHolds.gemini on fresh healthy usage while keeping exhausted 3p locked', () => {
    const accounts = makeAnonymizedAccounts();
    const stale = accounts.find((a) => a.id === 'acct_pro_stale_hold')!;
    expect(quotaRenewedSinceHold(stale.groupHolds!.gemini!, stale.usage, 'gemini', NOW)).toBe(true);
    expect(quotaRenewedSinceHold(stale.groupHolds!['3p']!, stale.usage, '3p', NOW)).toBe(false);
    expect(isRunnerVendorAccountQuotaBlocked(stale, NOW, geminiScope)).toBe(false);
    expect(isRunnerVendorAccountUsable(stale, NOW, geminiScope)).toBe(true);
    expect(isRunnerVendorAccountQuotaBlocked(stale, NOW, claudeScope)).toBe(true);
    expect(isRunnerVendorAccountUsable(stale, NOW, claudeScope)).toBe(false);
  });

  it('T1/T2/T3/T5/T6/T8: keeps dual-pool isolation, same-pool failover, 5:1:1:1 balance, pacing, stickiness, and fail-closed', () => {
    const accounts = makeAnonymizedAccounts();
    const pool: MachineVendorAccounts = {
      activeAccountId: 'acct_pro_1',
      routingMode: 'balanced',
      accounts,
    };

    // T2: 429 failover stays in 3p pool and skips exhausted account
    const failover = resolveNextRunnerVendorAccount(pool, 'acct_ultra_1', NOW, claudeScope, {
      role: 'worker',
    });
    expect(failover?.id).toBeDefined();
    expect(failover?.id).not.toBe('acct_ultra_1');
    expect(failover?.id).not.toBe('acct_pro_stale_hold');

    // T3: Ultra 5x + 3 Pro (0% used) -> 5:1:1:1
    const synT3: MachineVendorAccounts = {
      activeAccountId: 'Pro1',
      routingMode: 'balanced',
      accounts: ['Ultra', 'Pro1', 'Pro2', 'Pro3'].map((id) => ({
        id,
        label: id,
        paused: false,
        state: 'signed-in' as const,
        plan: id === 'Ultra' ? 'Google AI Ultra' : 'Google AI Pro',
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: 'gemini-weekly',
              name: 'gemini-weekly',
              durationMs: 7 * D,
              scope: { kind: 'models' as const, name: 'Gemini Models' },
              usedPercent: 0,
              resetsAt: new Date(NOW + 6 * D).toISOString(),
            },
          ],
        },
      })),
    };
    const inf3 = new Map<string, number>();
    const counts3: Record<string, number> = {};
    for (let i = 0; i < 8; i++) {
      const p = chooseRunnerVendorAccount(synT3, {
        now: NOW,
        scope: geminiScope,
        role: 'worker',
        inFlightByAccountId: inf3,
      });
      expect(p).not.toBeNull();
      inf3.set(p!.id, (inf3.get(p!.id) ?? 0) + 1);
      counts3[p!.id] = (counts3[p!.id] ?? 0) + 1;
    }
    expect(effectiveAccountPlanWeight(synT3.accounts[0]!)).toBe(5);
    expect(counts3).toEqual({ Ultra: 5, Pro1: 1, Pro2: 1, Pro3: 1 });

    // T5: Expiring weekly quota preferred
    const expiring: MachineAccountEntry = {
      id: 'A_expiring',
      label: 'A_expiring',
      paused: false,
      state: 'signed-in',
      plan: 'Google AI Pro',
      usage: {
        updatedAt: NOW,
        windows: [
          {
            id: 'gemini-weekly',
            name: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 70,
            resetsAt: new Date(NOW + 6 * H).toISOString(),
          },
        ],
      },
    };
    const fresh: MachineAccountEntry = {
      id: 'B_fresh',
      label: 'B_fresh',
      paused: false,
      state: 'signed-in',
      plan: 'Google AI Pro',
      usage: {
        updatedAt: NOW,
        windows: [
          {
            id: 'gemini-weekly',
            name: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 10,
            resetsAt: new Date(NOW + 6 * D).toISOString(),
          },
        ],
      },
    };
    expect(
      chooseRunnerVendorAccount(
        { activeAccountId: 'B_fresh', routingMode: 'balanced', accounts: [expiring, fresh] },
        { now: NOW, scope: geminiScope, role: 'worker' },
      )?.id,
    ).toBe('A_expiring');

    // T6: Coordinator stickiness preserves boundAccountId
    expect(
      chooseRunnerVendorAccount(pool, {
        now: NOW,
        scope: claudeScope,
        role: 'coordinator',
        boundAccountId: 'acct_pro_4',
      })?.id,
    ).toBe('acct_pro_4');

    // T8: All 3p exhausted + paused healthy -> fail-closed with earliestResumeAt
    const exhaustedPool: MachineAccountEntry[] = [
      {
        id: 'A',
        label: 'A',
        state: 'limited',
        plan: 'Google AI Pro',
        paused: false,
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: '3p-weekly',
              name: '3p-weekly',
              durationMs: 7 * D,
              scope: { kind: 'models', name: 'Claude and GPT models' },
              usedPercent: 100,
              resetsAt: new Date(NOW + 4 * H).toISOString(),
            },
          ],
        },
      },
      {
        id: 'B',
        label: 'B',
        state: 'limited',
        plan: 'Google AI Pro',
        paused: false,
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: '3p-weekly',
              name: '3p-weekly',
              durationMs: 7 * D,
              scope: { kind: 'models', name: 'Claude and GPT models' },
              usedPercent: 100,
              resetsAt: new Date(NOW + 2 * H).toISOString(),
            },
          ],
        },
      },
      {
        id: 'C_paused',
        label: 'C_paused',
        state: 'signed-in',
        plan: 'Google AI Pro',
        paused: true,
        usage: {
          updatedAt: NOW,
          windows: [
            {
              id: '3p-weekly',
              name: '3p-weekly',
              durationMs: 7 * D,
              scope: { kind: 'models', name: 'Claude and GPT models' },
              usedPercent: 0,
              resetsAt: new Date(NOW + 6 * D).toISOString(),
            },
          ],
        },
      },
    ];
    expect(
      chooseRunnerVendorAccount(
        { activeAccountId: 'A', routingMode: 'balanced', accounts: exhaustedPool },
        { now: NOW, scope: claudeScope, role: 'worker' },
      ),
    ).toBeNull();
    expect(earliestResumeAt(exhaustedPool, NOW, claudeScope, 'A')).toBe(NOW + 2 * H);
  });

  it('T9: counts shared Coordinator+Worker in-flight DB sessions and scoped burst reservations that release immediately', () => {
    const s = bootServer({ authToken: 'owner-token-t9-routing' });
    try {
      const m1 = insertMachine(s, { name: 'runner-t9' });
      const now = NOW;
      s.db
        .insert(sessionTable)
        .values([
          {
            id: 'sess_coord',
            teamId: s.team.id,
            kind: 'coordinator',
            runtime: 'antigravity',
            machineId: m1,
            status: 'active',
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 'sess_worker',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'antigravity',
            machineId: m1,
            status: 'opening',
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
          },
          {
            id: 'sess_idle_ignored',
            teamId: s.team.id,
            kind: 'worker',
            runtime: 'antigravity',
            machineId: m1,
            status: 'warm_idle',
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
          },
        ])
        .run();
      const fakeStore = {
        readSessionMetadata: (id: string) =>
          id === 'sess_coord' || id === 'sess_worker'
            ? { accountId: 'acct_a' }
            : { accountId: 'acct_a' },
      };
      const releaseA = acquireAccountDispatchReservation({
        teamId: s.team.id,
        machineId: m1,
        vendor: 'antigravity',
        accountId: 'acct_a',
        now: NOW,
      });
      const releaseB = acquireAccountDispatchReservation({
        teamId: s.team.id,
        machineId: m1,
        vendor: 'antigravity',
        accountId: 'acct_b',
        now: NOW,
      });
      try {
        const live = collectSharedInFlightByAccountId(s.db, fakeStore, {
          teamId: s.team.id,
          machineId: m1,
          runtime: 'antigravity',
          vendor: 'antigravity',
          now: NOW + 1_000,
        });
        expect(live.get('acct_a')).toBe(3);
        expect(live.get('acct_b')).toBe(1);

        // Calling release removes the exact reservation immediately without waiting for TTL
        releaseA();
        const afterReleaseA = collectSharedInFlightByAccountId(s.db, fakeStore, {
          teamId: s.team.id,
          machineId: m1,
          runtime: 'antigravity',
          vendor: 'antigravity',
          now: NOW + 1_000,
        });
        expect(afterReleaseA.get('acct_a')).toBe(2);
        expect(afterReleaseA.get('acct_b')).toBe(1);

        // Idempotent double-release does not throw or affect other reservations
        releaseA();

        // After 5s TTL, unreleased reservations expire while active DB sessions remain counted
        const afterTtl = collectSharedInFlightByAccountId(s.db, fakeStore, {
          teamId: s.team.id,
          machineId: m1,
          runtime: 'antigravity',
          vendor: 'antigravity',
          now: NOW + 6_000,
        });
        expect(afterTtl.get('acct_a')).toBe(2);
        expect(afterTtl.get('acct_b')).toBeUndefined();
      } finally {
        releaseA();
        releaseB();
      }
    } finally {
      s.dispose();
    }
  });

  it('prefers nearly expiring Pro accounts over an over-burned Ultra account (30% left, 5d to reset)', () => {
    const ultra: MachineAccountEntry = {
      id: 'ultra-1',
      label: 'ultra-1',
      state: 'signed-in',
      plan: 'Google AI Ultra',
      weight: 5,
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            id: 'gemini-weekly',
            name: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 70,
            resetsAt: new Date(NOW + 5 * D).toISOString(),
          },
          {
            id: 'gemini-5h',
            name: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: new Date(NOW + 5 * H).toISOString(),
          },
        ],
      },
    };
    const proA: MachineAccountEntry = {
      id: 'pro-a',
      label: 'pro-a',
      state: 'signed-in',
      plan: 'Google AI Pro',
      weight: 1,
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            id: 'gemini-weekly',
            name: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 50.9,
            resetsAt: new Date(NOW + 1.63 * D).toISOString(),
          },
          {
            id: 'gemini-5h',
            name: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 26.8,
            resetsAt: new Date(NOW + 4 * H).toISOString(),
          },
        ],
      },
    };
    const proB: MachineAccountEntry = {
      id: 'pro-b',
      label: 'pro-b',
      state: 'signed-in',
      plan: 'Google AI Pro',
      weight: 1,
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            id: 'gemini-weekly',
            name: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 61.4,
            resetsAt: new Date(NOW + 1.84 * D).toISOString(),
          },
          {
            id: 'gemini-5h',
            name: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: new Date(NOW + 5 * H).toISOString(),
          },
        ],
      },
    };
    expect(pacedRemainingEffectiveCapacity(ultra, NOW, geminiScope)).toBeLessThan(
      pacedRemainingEffectiveCapacity(proA, NOW, geminiScope),
    );
    expect(pacedRemainingEffectiveCapacity(ultra, NOW, geminiScope)).toBeLessThan(
      pacedRemainingEffectiveCapacity(proB, NOW, geminiScope),
    );
    const pool: MachineVendorAccounts = {
      activeAccountId: 'ultra-1',
      routingMode: 'balanced',
      accounts: [ultra, proA, proB],
    };
    expect(
      chooseRunnerVendorAccount(pool, { now: NOW, scope: geminiScope, role: 'worker' })?.id,
    ).not.toBe('ultra-1');
    expect(
      chooseRunnerVendorAccount(
        { activeAccountId: 'ultra-1', routingMode: 'balanced', accounts: [ultra, proB] },
        { now: NOW, scope: geminiScope, role: 'worker' },
      )?.id,
    ).toBe('pro-b');
  });

  it('aligns cooldownUntil to explicit upstream resetsAt instead of forcing a 5h lock, keeping 5h default when resetsAt is null', () => {
    const s = bootServer({ authToken: 'owner-token-cooldown-align' });
    try {
      const acctA: MachineAccountEntry = {
        id: 'acct-a',
        label: 'acct-a',
        state: 'signed-in',
        paused: false,
      };
      const acctB: MachineAccountEntry = {
        id: 'acct-b',
        label: 'acct-b',
        state: 'signed-in',
        paused: false,
      };
      const mId = insertMachine(s, {
        name: 'cooldown-runner',
        kind: 'local',
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            antigravity: {
              activeAccountId: 'acct-a',
              routingMode: 'balanced',
              accounts: [acctA, acctB],
            },
          },
        },
      });
      const frames: Array<Record<string, unknown>> = [];
      const unsub = s.machineHub.subscribeMachine(s.team.id, mId, (frame) => {
        frames.push(frame as Record<string, unknown>);
      });
      try {
        const row = s.db.select().from(machineTable).where(eq(machineTable.id, mId)).get()!;
        const explicitReset = NOW + 53 * 60_000;
        retireRunnerAccountOnQuota(
          { db: s.db, hub: s.hub, machineHub: s.machineHub },
          {
            machineRow: row,
            caps: row.capabilities,
            vendor: 'antigravity',
            fromAccountId: 'acct-a',
            nextAccount: acctB,
            model: 'gemini-4-neon',
            resetsAt: explicitReset,
            now: NOW,
          },
        );
        const patchWithReset = frames.find(
          (f) => f.type === 'machine.account.patch' && f.accountId === 'acct-a',
        );
        expect(patchWithReset?.limitedUntil).toBe(explicitReset);
        expect(patchWithReset?.cooldownUntil).toBe(explicitReset);
        const persistedA = s.db
          .select()
          .from(machineTable)
          .where(eq(machineTable.id, mId))
          .get()
          ?.capabilities?.accounts?.antigravity?.accounts.find((a) => a.id === 'acct-a');
        expect(persistedA?.groupHolds?.gemini?.limitedUntil).toBe(explicitReset);
        expect(persistedA?.groupHolds?.gemini?.cooldownUntil).toBe(explicitReset);

        frames.length = 0;
        const row2 = s.db.select().from(machineTable).where(eq(machineTable.id, mId)).get()!;
        retireRunnerAccountOnQuota(
          { db: s.db, hub: s.hub, machineHub: s.machineHub },
          {
            machineRow: row2,
            caps: row2.capabilities,
            vendor: 'antigravity',
            fromAccountId: 'acct-b',
            nextAccount: acctA,
            model: 'gemini-4-neon',
            resetsAt: null,
            now: NOW,
          },
        );
        const patchNoReset = frames.find(
          (f) => f.type === 'machine.account.patch' && f.accountId === 'acct-b',
        );
        expect(patchNoReset?.limitedUntil).toBe(NOW + 5 * H);
        expect(patchNoReset?.cooldownUntil).toBe(NOW + 5 * H);
      } finally {
        unsub();
      }
    } finally {
      s.dispose();
    }
  });

  it('caps imminent expiring Pro surplus so 8 concurrent dispatches do not stampede one account', () => {
    const expiringPro: MachineAccountEntry = {
      id: 'pro-expiring-6h',
      label: 'pro-expiring-6h',
      state: 'signed-in',
      plan: 'Google AI Pro',
      weight: 1,
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            id: 'gemini-weekly',
            name: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: new Date(NOW + 6 * H).toISOString(),
          },
          {
            id: 'gemini-5h',
            name: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: new Date(NOW + 5 * H).toISOString(),
          },
        ],
      },
    };
    const healthyProA: MachineAccountEntry = {
      id: 'pro-healthy-a',
      label: 'pro-healthy-a',
      state: 'signed-in',
      plan: 'Google AI Pro',
      weight: 1,
      paused: false,
      usage: {
        updatedAt: NOW,
        windows: [
          {
            id: 'gemini-weekly',
            name: 'gemini-weekly',
            durationMs: 7 * D,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 20,
            resetsAt: new Date(NOW + 6 * D).toISOString(),
          },
          {
            id: 'gemini-5h',
            name: 'gemini-5h',
            durationMs: 5 * H,
            scope: { kind: 'models', name: 'Gemini Models' },
            usedPercent: 0,
            resetsAt: new Date(NOW + 5 * H).toISOString(),
          },
        ],
      },
    };
    const healthyProB: MachineAccountEntry = { ...healthyProA, id: 'pro-healthy-b', label: 'b' };
    const pool: MachineVendorAccounts = {
      activeAccountId: 'pro-expiring-6h',
      routingMode: 'balanced',
      accounts: [expiringPro, healthyProA, healthyProB],
    };
    const inFlight = new Map<string, number>();
    const counts: Record<string, number> = {};
    for (let i = 0; i < 8; i += 1) {
      const pick = chooseRunnerVendorAccount(pool, {
        now: NOW,
        scope: geminiScope,
        role: 'worker',
        inFlightByAccountId: inFlight,
      });
      expect(pick).not.toBeNull();
      counts[pick!.id] = (counts[pick!.id] ?? 0) + 1;
      inFlight.set(pick!.id, (inFlight.get(pick!.id) ?? 0) + 1);
    }
    expect(counts['pro-expiring-6h'] ?? 0).toBeLessThan(8);
    expect(counts['pro-healthy-a'] ?? 0).toBeGreaterThanOrEqual(1);
    expect(counts['pro-healthy-b'] ?? 0).toBeGreaterThanOrEqual(1);
  });

  it('selectAccount passes store so Coordinator sees active Worker load and isolates multiple local machines', () => {
    const s = bootServer({ authToken: 'owner-token-coord-in-flight' });
    try {
      const mLocalA = insertMachine(s, {
        name: 'local-runner-a',
        kind: 'local',
        capabilities: {
          mcpServers: [],
          skills: [],
          accounts: {
            antigravity: {
              activeAccountId: 'acct_busy',
              routingMode: 'balanced',
              accounts: [
                { id: 'acct_busy', label: 'busy', state: 'signed-in', paused: false },
                { id: 'acct_idle', label: 'idle', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      });
      const mLocalB = insertMachine(s, { name: 'local-runner-b', kind: 'local' });
      s.db
        .insert(sessionTable)
        .values({
          id: 'sess_worker_busy',
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'antigravity',
          machineId: mLocalA,
          status: 'active',
          epochCursors: {},
          createdAt: NOW,
          updatedAt: NOW,
        })
        .run();
      s.db
        .insert(sessionTable)
        .values({
          id: 'sess_coord_on_b',
          teamId: s.team.id,
          kind: 'coordinator',
          runtime: 'antigravity',
          machineId: mLocalB,
          status: 'active',
          epochCursors: {},
          createdAt: NOW,
          updatedAt: NOW,
        })
        .run();
      const fakeStore = {
        readSessionMetadata: (id: string) =>
          id === 'sess_worker_busy'
            ? { accountId: 'acct_busy' }
            : id === 'sess_coord_on_b'
              ? { accountId: 'acct_idle' }
              : null,
        sessionByDispatchClientMessageId: () => undefined,
      };
      const picked = selectAccount(
        { deps: { db: s.db, homeDir: undefined, store: fakeStore } } as never,
        { teamId: s.team.id, threadId: 'thread-in-flight' },
        'antigravity',
        'gemini-4-neon',
        { dropStickiness: true },
      );
      expect(picked.kind).toBe('selected');
      if (picked.kind === 'selected') {
        expect(picked.machineId).toBe(mLocalA);
        expect(picked.account.id).toBe('acct_idle');
      }
      const countsA = collectSharedInFlightByAccountId(s.db, fakeStore, {
        teamId: s.team.id,
        machineId: mLocalA,
        runtime: 'antigravity',
        vendor: 'antigravity',
        now: NOW,
      });
      const countsB = collectSharedInFlightByAccountId(s.db, fakeStore, {
        teamId: s.team.id,
        machineId: mLocalB,
        runtime: 'antigravity',
        vendor: 'antigravity',
        now: NOW,
      });
      expect(countsA.get('acct_busy')).toBe(1);
      expect(countsA.get('acct_idle')).toBeUndefined();
      expect(countsB.get('acct_idle')).toBe(1);
    } finally {
      s.dispose();
    }
  });
});
