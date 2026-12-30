import {
  ACCOUNT_ROUTING_MODES,
  ACCOUNT_VENDORS,
  accountSwitchedContentSchema,
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineVendorAccounts,
  parseStoredCapabilities,
} from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { chiefMessage, machine, team, user } from '../src/db/schema.js';
import { shouldForceCoordinatorCompactionHandoff } from '../src/services/coordinator/coordinator-compaction-routing.js';
import {
  hasHeadroomForRole,
  remainingEffectiveCapacity,
} from '../src/services/machines/account-pool-routing.js';
import { chooseRunnerVendorAccount } from '../src/services/machines/runner-account-eligibility.js';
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
  weight: 1,
  ...o,
});
const makeUsage = (usedPercent: number) => ({
  updatedAt: NOW - 5_000,
  windows: [
    { id: '5h', name: '5h', usedPercent, resetsAt: new Date(NOW + 3_600_000).toISOString() },
  ],
});

describe('issue #7797', () => {
  test('retireRunnerAccountOnQuota updates activeAccountId and notifies runner', () => {
    const db = openDbWithHandle(':memory:').db;
    db.insert(team).values({ id: 't1', name: 'T1', createdAt: NOW }).run();
    const a1 = makeAccount('a1');
    const a2 = makeAccount('a2');
    const caps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      accounts: { antigravity: { activeAccountId: 'a1', accounts: [a1, a2] } },
    };
    db.insert(machine)
      .values({
        id: 'm1',
        teamId: 't1',
        name: 'mac',
        online: true,
        capabilities: caps,
        createdAt: NOW,
      } as typeof machine.$inferInsert)
      .run();
    const sent: unknown[] = [];
    retireRunnerAccountOnQuota(
      {
        db,
        hub: { publish: () => {} } as never,
        machineHub: {
          sendToMachine: (_m: string, p: unknown) => {
            sent.push(p);
            return true;
          },
        } as never,
      },
      {
        machineRow: db.select().from(machine).all()[0]!,
        caps,
        vendor: 'antigravity',
        fromAccountId: 'a1',
        nextAccount: a2,
        model: 'gemini-3-pro',
        resetsAt: NOW + 3_600_000,
        now: NOW,
      },
    );
    const updatedCaps = parseStoredCapabilities(db.select().from(machine).all()[0]!.capabilities);
    expect(updatedCaps?.accounts?.antigravity?.activeAccountId).toBe('a2');
    expect(sent).toContainEqual({
      type: 'machine.account.set_active',
      vendor: 'antigravity',
      accountId: 'a2',
    });
  });

  test('effective capacity and 0.15 reserve floor across all 17 ACCOUNT_VENDORS', () => {
    expect(ACCOUNT_VENDORS).toHaveLength(17);
    expect([...ACCOUNT_ROUTING_MODES]).toEqual(['balanced', 'order', 'manual']);
    const pro85 = makeAccount('pro', { weight: 1, plan: 'Pro', usage: makeUsage(85) });
    const ultra96 = makeAccount('u96', { weight: 5, plan: 'Ultra', usage: makeUsage(96) });
    const ultra97 = makeAccount('u97', { weight: 5, plan: 'Ultra', usage: makeUsage(97) });
    const nullQ = makeAccount('nq', { weight: 2, plan: 'Max' });
    for (const vendor of ACCOUNT_VENDORS) {
      const scope = { vendor };
      expect(remainingEffectiveCapacity(pro85, NOW, scope)).toBeCloseTo(0.15, 6);
      expect(hasHeadroomForRole(pro85, NOW, scope, 'worker')).toBe(false);
      expect(remainingEffectiveCapacity(ultra96, NOW, scope)).toBeCloseTo(0.2, 6);
      expect(hasHeadroomForRole(ultra96, NOW, scope, 'worker')).toBe(true);
      expect(remainingEffectiveCapacity(ultra97, NOW, scope)).toBeCloseTo(0.15, 6);
      expect(hasHeadroomForRole(ultra97, NOW, scope, 'worker')).toBe(false);
      expect(remainingEffectiveCapacity(nullQ, NOW, scope)).toBeCloseTo(2.0, 6);
    }
    const pool: MachineVendorAccounts = {
      activeAccountId: 'pro',
      accounts: [
        makeAccount('pro', { weight: 1, usage: makeUsage(20) }),
        makeAccount('ultra', { weight: 5, usage: makeUsage(50) }),
      ],
    };
    const chosen = chooseRunnerVendorAccount(pool, {
      now: NOW,
      scope: { vendor: 'claude', model: 'claude-sonnet-4-6' },
      role: 'worker',
      machineId: 'm1',
      inFlightByAccountId: new Map([['ultra', 1]]),
    });
    expect(chosen?.id).toBe('ultra');
  });

  test('compaction reroute enforces cooldown and >= 0.2 advantage', () => {
    const small: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { usage: makeUsage(40) }),
        makeAccount('a2', { usage: makeUsage(30) }),
      ],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: small,
        currentAccountId: 'a1',
        now: NOW,
        scope: { vendor: 'claude' },
      }),
    ).toEqual({ forceHandoff: false });
    const big: MachineVendorAccounts = {
      activeAccountId: 'a1',
      routingMode: 'balanced',
      accounts: [
        makeAccount('a1', { usage: makeUsage(50) }),
        makeAccount('a2', { usage: makeUsage(20) }),
      ],
    };
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: big,
        currentAccountId: 'a1',
        now: NOW,
        scope: { vendor: 'claude' },
        lastRerouteAt: NOW - 60_000,
      }),
    ).toEqual({ forceHandoff: false });
    expect(
      shouldForceCoordinatorCompactionHandoff({
        pool: big,
        currentAccountId: 'a1',
        now: NOW,
        scope: { vendor: 'claude' },
        lastRerouteAt: NOW - 15 * 60_000,
      }).forceHandoff,
    ).toBe(true);
  });

  test('single-path native summary and model-bucket 429 reason on account_switched', () => {
    expect(oarHandoffSummaryKindSchema.safeParse('compaction_model').success).toBe(false);
    expect(oarHandoffSummaryKindSchema.safeParse('native').success).toBe(true);
    const db = openDbWithHandle(':memory:').db;
    db.insert(team).values({ id: 't1', name: 'T1', createdAt: NOW }).run();
    db.insert(user)
      .values({ id: 'u1', displayName: 'U1', createdAt: NOW } as typeof user.$inferInsert)
      .run();
    writeCoordinatorAccountSwitchedNotice(
      {
        db,
        hub: { publish: () => {} } as never,
        user: { id: 'u1', email: 'u1@e.com', displayName: 'U1' } as never,
      },
      {
        teamId: 't1',
        machineId: 'm1',
        machineName: 'mac',
        vendor: 'antigravity',
        fromLabel: 'A1',
        toLabel: 'A2',
        automatic: true,
        moved: 1,
        summary: 'Completed step 1.',
        limitedModel: 'Orchestrator (Neon)',
        limitReason: 'Individual quota reached',
      },
    );
    const rows = db.select().from(chiefMessage).all();
    const switchedRow = rows.find(
      (r) => typeof r.content === 'string' && r.content.includes('account_switched'),
    )!;
    const parsed = accountSwitchedContentSchema.parse(JSON.parse(switchedRow.content as string));
    expect(parsed.summary).toBe('Completed step 1.');
    expect(parsed.limitedModel).toBe('Orchestrator (Neon)');
    expect(parsed.limitReason).toBe('Individual quota reached');
  });
});
