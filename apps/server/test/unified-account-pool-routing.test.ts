import {
  ACCOUNT_SWITCHED_KIND,
  ACCOUNT_VENDORS,
  accountSupportsModel,
  accountSwitchedContentSchema,
  DEFAULT_ACCOUNT_ROUTING_POLICY,
  defaultPlanWeight,
  type MachineAccountEntry,
  type MachineVendorAccounts,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { openDb } from '../src/db/client.js';
import { chiefMessage, machine, team } from '../src/db/schema.js';
import { shouldForceCoordinatorCompactionHandoff } from '../src/services/coordinator/coordinator-compaction-routing.js';
import {
  COORDINATOR_RESERVE_CAPACITY,
  effectiveCapacityScore,
  effectiveRemainingCapacity,
  hasHeadroomForRole,
  REROUTE_HYSTERESIS_CAPACITY,
} from '../src/services/machines/account-pool-routing.js';
import {
  chooseRunnerVendorAccount,
  isRunnerVendorAccountUsable,
} from '../src/services/machines/runner-account-eligibility.js';
import { oarHandoffSummaryKindSchema } from '../src/services/oar/oar-session-handoff.js';
import {
  retireRunnerAccountOnQuota,
  writeCoordinatorAccountSwitchedNotice,
} from '../src/services/providers/account-switch-effects.js';

const NOW = 1_750_000_000_000;
const makeAccount = (id: string, o: Partial<MachineAccountEntry> = {}): MachineAccountEntry => ({
  id,
  label: id,
  state: 'signed-in',
  paused: false,
  ...o,
});
const makeUsage = (usedPercent: number) => ({
  updatedAt: NOW - 10_000,
  windows: [
    { id: '5h', name: '5h', usedPercent, resetsAt: new Date(NOW + 3_600_000).toISOString() },
  ],
});

describe('unified all-harness effective capacity routing and one-way model-tier guard (#7779)', () => {
  test('declares plan weights (Ultra=5, Max=3, Pro=1, Free=1) and default balanced policy', () => {
    expect(ACCOUNT_VENDORS.length).toBeGreaterThanOrEqual(17);
    expect(DEFAULT_ACCOUNT_ROUTING_POLICY).toBe('balanced');
    expect(defaultPlanWeight('Ultra')).toBe(5);
    expect(defaultPlanWeight('Max')).toBe(3);
    expect(defaultPlanWeight('Pro')).toBe(1);
    expect(defaultPlanWeight('Free')).toBe(1);
    expect(defaultPlanWeight(undefined)).toBe(1);
  });

  test('one-way model-tier guard allows Free on Free-tier models and blocks Pro/Ultra-only models', () => {
    const free = makeAccount('free-1', { plan: 'Free' });
    const pro = makeAccount('pro-1', { plan: 'Pro' });
    const ultra = makeAccount('ultra-1', { plan: 'Ultra' });
    expect(accountSupportsModel(free, 'helium')).toBe(true);
    expect(accountSupportsModel(free, 'gemini-2.5-flash')).toBe(true);
    expect(accountSupportsModel(free, 'gemini-pro-orchestrator-neon')).toBe(false);
    expect(accountSupportsModel(free, 'claude-opus-4-6')).toBe(false);
    expect(accountSupportsModel(pro, 'gemini-pro-orchestrator-neon')).toBe(true);
    expect(accountSupportsModel(ultra, 'claude-opus-4-6')).toBe(true);

    const pool: MachineVendorAccounts = {
      activeAccountId: 'free-1',
      routingMode: 'weight',
      accounts: [free, pro],
    };
    expect(
      chooseRunnerVendorAccount(pool, {
        now: NOW,
        scope: { vendor: 'antigravity', model: 'gemini-pro-orchestrator-neon' },
        role: 'worker',
        machineId: 'm-tier',
      })?.id,
    ).toBe('pro-1');
    expect(
      isRunnerVendorAccountUsable(free, NOW, {
        vendor: 'antigravity',
        model: 'gemini-pro-orchestrator-neon',
      }),
    ).toBe(false);
    expect(isRunnerVendorAccountUsable(free, NOW, { vendor: 'antigravity', model: 'helium' })).toBe(
      true,
    );
  });

  test('enforces unified 0.15 effective capacity reserve floor (Pro 15%, Ultra 3%) and in-flight scoring', () => {
    expect(COORDINATOR_RESERVE_CAPACITY).toBe(0.15);
    expect(REROUTE_HYSTERESIS_CAPACITY).toBe(0.2);
    const proAt85 = makeAccount('pro-85', { plan: 'Pro', usage: makeUsage(85) });
    const ultraAt90 = makeAccount('ultra-90', { plan: 'Ultra', usage: makeUsage(90) });
    const ultraAt97 = makeAccount('ultra-97', { plan: 'Ultra', usage: makeUsage(97) });
    const unknownQuota = makeAccount('pro-null', { plan: 'Pro' });

    expect(effectiveRemainingCapacity(proAt85, NOW)).toBeCloseTo(0.15, 5);
    expect(hasHeadroomForRole(proAt85, NOW, undefined, 'worker')).toBe(false);
    expect(hasHeadroomForRole(proAt85, NOW, undefined, 'coordinator')).toBe(true);
    expect(effectiveRemainingCapacity(ultraAt90, NOW)).toBeCloseTo(0.5, 5);
    expect(hasHeadroomForRole(ultraAt90, NOW, undefined, 'worker')).toBe(true);
    expect(effectiveRemainingCapacity(ultraAt97, NOW)).toBeCloseTo(0.15, 5);
    expect(hasHeadroomForRole(ultraAt97, NOW, undefined, 'worker')).toBe(false);
    expect(effectiveRemainingCapacity(unknownQuota, NOW)).toBe(1);
    expect(effectiveCapacityScore(unknownQuota, NOW, undefined, 1)).toBe(0.5);
  });

  test('compaction reroute enforces >= 0.2 effective capacity advantage hysteresis', () => {
    const scope = { vendor: 'claude' as const, model: 'claude-sonnet-4-6' };
    const smallGap: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'weight',
      accounts: [
        makeAccount('a1', { plan: 'Pro', usage: makeUsage(40) }),
        makeAccount('a2', { plan: 'Pro', usage: makeUsage(30) }),
      ],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: smallGap,
        currentAccountId: 'a1',
        now: NOW,
        scope,
      }),
    ).toEqual({ forceHandoff: false });

    const largeGap: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'weight',
      accounts: [
        makeAccount('a1', { plan: 'Pro', usage: makeUsage(50) }),
        makeAccount('a2', { plan: 'Ultra', usage: makeUsage(20) }),
      ],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: largeGap,
        currentAccountId: 'a1',
        now: NOW,
        scope,
      }),
    ).toEqual({ forceHandoff: true, reason: 'weight_skew' });
  });

  test('retireRunnerAccountOnQuota updates activeAccountId to nextAccount.id', () => {
    const db = openDb(':memory:');
    db.insert(team).values({ id: 't1', name: 'Team', createdAt: NOW }).run();
    const initialCaps = {
      mcpServers: [],
      skills: [],
      accounts: {
        antigravity: {
          activeAccountId: 'acc-1',
          canSignIn: true,
          accounts: [
            makeAccount('acc-1', { label: 'xmon345' }),
            makeAccount('acc-2', { label: '9xmon128' }),
          ],
        },
      },
    };
    db.insert(machine)
      .values({
        id: 'm1',
        teamId: 't1',
        name: 'Mac mini',
        capabilities: initialCaps as never,
        createdAt: NOW,
        updatedAt: NOW,
      } as never)
      .run();
    const row = db.select().from(machine).all()[0]!;
    retireRunnerAccountOnQuota(
      { db, hub: { publish: () => {} }, machineHub: { sendToMachine: () => {} } } as never,
      {
        machineRow: row,
        caps: initialCaps,
        vendor: 'antigravity',
        fromAccountId: 'acc-1',
        nextAccount: makeAccount('acc-2', { label: '9xmon128' }),
        model: 'gemini-pro-orchestrator-neon',
        resetsAt: NOW + 3_600_000,
        now: NOW,
      },
    );
    const rawCaps = db.select().from(machine).all()[0]!.capabilities as
      | { accounts?: { antigravity?: { activeAccountId?: string } } }
      | string
      | null;
    const updatedCaps = typeof rawCaps === 'string' ? JSON.parse(rawCaps) : (rawCaps ?? {});
    expect(updatedCaps.accounts.antigravity.activeAccountId).toBe('acc-2');
  });

  test('account_switched schema and notice persist summary and triggeredModel, and handoff uses native_model', () => {
    expect(oarHandoffSummaryKindSchema.safeParse('native_model').success).toBe(true);
    expect(oarHandoffSummaryKindSchema.safeParse('compaction_model').success).toBe(false);
    const db = openDb(':memory:');
    db.insert(team).values({ id: 't1', name: 'Team', createdAt: NOW }).run();
    writeCoordinatorAccountSwitchedNotice(
      {
        db,
        hub: { publish: () => {} } as never,
        user: { id: 'u1', displayName: 'Owner', email: 'o@example.com' } as never,
      },
      {
        teamId: 't1',
        machineId: 'm1',
        machineName: 'Mac mini',
        vendor: 'antigravity',
        fromLabel: 'xmon345',
        toLabel: '9xmon128',
        automatic: true,
        moved: 1,
        summary: 'Completed step 1.',
        triggeredModel: 'gemini-pro-orchestrator-neon',
      },
    );
    const switchedRow = db
      .select()
      .from(chiefMessage)
      .all()
      .find((r) => r.id.startsWith('account-switched-'))!;
    const parsed = accountSwitchedContentSchema.parse(
      typeof switchedRow.content === 'string'
        ? JSON.parse(switchedRow.content)
        : switchedRow.content,
    );
    expect(parsed.kind).toBe(ACCOUNT_SWITCHED_KIND);
    expect(parsed.summary).toBe('Completed step 1.');
    expect(parsed.triggeredModel).toBe('gemini-pro-orchestrator-neon');
  });
});
