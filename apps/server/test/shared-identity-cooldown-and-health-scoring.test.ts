import type { MachineAccountEntry, MachineCapabilities, MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { openDbWithHandle } from '../src/db/client.js';
import { machine, session, team } from '../src/db/schema.js';
import { markPresence } from '../src/services/machines/machine-presence.js';
import { tryWorkerDispatchRunner } from '../src/services/oar/worker-dispatch-runner-selection.js';
import { retireRunnerAccountOnQuota } from '../src/services/providers/account-switch-effects.js';
import {
  normalizeAccountIdentity,
  sharedCooldownKey,
} from '../src/services/providers/shared-identity-cooldown.js';
import { TeamStreamHub } from '../src/system/events.js';

const NOW = Date.now() - 20 * 60_000;
const HOUR = 60 * 60 * 1000;

const acct = (id: string, extra: Partial<MachineAccountEntry> = {}): MachineAccountEntry => ({
  id,
  label: id,
  state: 'signed-in',
  paused: false,
  weight: 1,
  ...extra,
});

const usage = (
  windows: Array<{ id: string; usedPercent: number; durationMs?: number; resetsAt?: string }>,
  updatedAt = NOW,
) => ({ updatedAt, windows: windows.map((w) => ({ name: w.id, ...w })) });

const caps = (
  accounts: MachineCapabilities['accounts'],
  extra: Partial<MachineCapabilities> = {},
): MachineCapabilities => ({
  mcpServers: [],
  skills: [],
  runnerProtocolVersion: 5,
  runtimes: [
    {
      runtime: 'claude',
      installState: 'available',
      authState: 'logged_in',
      installable: false,
      probedAt: NOW,
    },
    {
      runtime: 'antigravity',
      installState: 'available',
      authState: 'logged_in',
      installable: false,
      probedAt: NOW,
    },
  ],
  accounts,
  ...extra,
});

function setup() {
  const db = openDbWithHandle(':memory:').db;
  const hub = new TeamStreamHub();
  const patches: Array<{ machineId: string; ev: MachineStreamEvent }> = [];
  const connected = new Set<string>();
  const machineHub = {
    isConnected: (id: string) => connected.has(id),
    sendToMachine: (machineId: string, ev: MachineStreamEvent) => {
      patches.push({ machineId, ev });
      return true;
    },
    wake: () => {},
  };
  db.insert(team)
    .values({ id: 't1', name: 'Team 1', createdAt: NOW, automaticAccountSwitching: true })
    .run();
  const addRunner = (id: string, c: MachineCapabilities) => {
    connected.add(id);
    db.insert(machine)
      .values({
        id,
        teamId: 't1',
        name: id,
        kind: 'local',
        online: true,
        lastSeenAt: NOW,
        capabilities: c,
      })
      .run();
    return db.select().from(machine).where(eq(machine.id, id)).get()!;
  };
  return { db, hub, machineHub, patches, addRunner };
}

describe('shared identity cooldown key and propagation', () => {
  test('keys by (vendor, normalizedIdentity, quotaGroup) with (machineId, accountId) fallback', () => {
    expect(normalizeAccountIdentity('  Alice@Example.COM  ')).toBe('alice@example.com');
    expect(normalizeAccountIdentity('   ')).toBeNull();
    expect(normalizeAccountIdentity(undefined)).toBeNull();
    expect(
      sharedCooldownKey({
        vendor: 'claude',
        identity: ' Alice@Example.COM ',
        machineId: 'm-a',
        accountId: 'a1',
        quotaGroup: null,
      }),
    ).toBe('id:claude:alice@example.com:*');
    expect(
      sharedCooldownKey({
        vendor: 'antigravity',
        identity: 'alice@example.com',
        machineId: 'm-a',
        accountId: 'a1',
        quotaGroup: 'gemini',
      }),
    ).toBe('id:antigravity:alice@example.com:gemini');
    expect(
      sharedCooldownKey({
        vendor: 'claude',
        identity: undefined,
        machineId: 'm-a',
        accountId: 'a1',
        quotaGroup: null,
      }),
    ).toBe('acct:claude:m-a:a1:*');
  });

  test('propagates hold to shared-identity sibling, isolates distinct/absent identities, and clears globally on renewal', () => {
    const { db, hub, machineHub, patches, addRunner } = setup();
    const rowA = addRunner(
      'm-a',
      caps({
        claude: {
          activeAccountId: 'a1',
          accounts: [acct('a1', { identity: 'Alice@Example.com' })],
        },
      }),
    );
    addRunner(
      'm-b',
      caps({
        claude: {
          activeAccountId: 'b1',
          accounts: [acct('b1', { identity: ' alice@example.com ' })],
        },
      }),
    );
    addRunner(
      'm-c',
      caps({
        claude: { activeAccountId: 'c1', accounts: [acct('c1', { identity: 'bob@example.com' })] },
      }),
    );
    addRunner('m-d', caps({ claude: { activeAccountId: 'd1', accounts: [acct('d1')] } }));

    const resetsAt = NOW + 2 * HOUR;
    retireRunnerAccountOnQuota(
      { db, hub, machineHub },
      {
        machineRow: rowA,
        caps: rowA.capabilities,
        vendor: 'claude',
        fromAccountId: 'a1',
        nextAccount: null,
        model: 'claude-sonnet-4-6',
        resetsAt,
        now: NOW,
      },
    );

    const read = (mId: string, aId: string) =>
      db
        .select()
        .from(machine)
        .where(eq(machine.id, mId))
        .get()
        ?.capabilities?.accounts?.claude?.accounts.find((a) => a.id === aId);

    expect(read('m-a', 'a1')?.limitedUntil).toBe(resetsAt);
    expect(read('m-b', 'b1')?.limitedUntil).toBe(resetsAt);
    expect(read('m-b', 'b1')?.state).toBe('limited');
    expect(read('m-c', 'c1')?.limitedUntil).toBeUndefined();
    expect(read('m-d', 'd1')?.limitedUntil).toBeUndefined();
    expect(
      patches.some(
        (p) =>
          p.machineId === 'm-b' &&
          p.ev.type === 'machine.account.patch' &&
          p.ev.accountId === 'b1' &&
          p.ev.limitedUntil === resetsAt,
      ),
    ).toBe(true);
    expect(patches.some((p) => p.machineId === 'm-c' || p.machineId === 'm-d')).toBe(false);

    const renewedNow = NOW + 10 * 60_000;
    markPresence(
      {
        db,
        hub,
        machineHub: machineHub as never,
        box: {} as never,
        user: {} as never,
        reposDir: '/tmp',
        attachmentsDir: '/tmp',
        skillsDir: '/tmp',
      },
      'm-b',
      {
        capabilities: caps({
          claude: {
            activeAccountId: 'b1',
            accounts: [
              acct('b1', {
                identity: 'alice@example.com',
                usage: usage(
                  [
                    {
                      id: '5h',
                      usedPercent: 5,
                      durationMs: 5 * HOUR,
                      resetsAt: new Date(renewedNow + 5 * HOUR - 60_000).toISOString(),
                    },
                  ],
                  renewedNow,
                ),
              }),
            ],
          },
        }),
      },
      true,
    );

    expect(read('m-b', 'b1')?.limitedUntil).toBeUndefined();
    expect(read('m-b', 'b1')?.state).toBe('signed-in');
    expect(read('m-a', 'a1')?.limitedUntil).toBeUndefined();
    expect(read('m-a', 'a1')?.state).toBe('signed-in');
  });

  test('propagates only the exhausted quota group across dual-quota siblings', () => {
    const { db, hub, machineHub, addRunner } = setup();
    const rowA = addRunner(
      'm-a',
      caps({
        antigravity: {
          activeAccountId: 'ag-a',
          accounts: [acct('ag-a', { identity: 'shared@example.com' })],
        },
      }),
    );
    addRunner(
      'm-b',
      caps({
        antigravity: {
          activeAccountId: 'ag-b',
          accounts: [acct('ag-b', { identity: 'shared@example.com' })],
        },
      }),
    );
    const resetsAt = NOW + HOUR;
    retireRunnerAccountOnQuota(
      { db, hub, machineHub },
      {
        machineRow: rowA,
        caps: rowA.capabilities,
        vendor: 'antigravity',
        fromAccountId: 'ag-a',
        nextAccount: null,
        model: 'gemini-2.5-pro',
        resetsAt,
        now: NOW,
      },
    );
    const b = db
      .select()
      .from(machine)
      .where(eq(machine.id, 'm-b'))
      .get()
      ?.capabilities?.accounts?.antigravity?.accounts.find((a) => a.id === 'ag-b');
    expect(b?.groupHolds?.gemini?.limitedUntil).toBe(resetsAt);
    expect(b?.groupHolds?.['3p']).toBeUndefined();
    expect(b?.state).toBe('signed-in');
  });
});

describe('multi-runner account health co-scoring with warm project affinity', () => {
  test('prefers healthier account bucket and avoids 85%+ reserve-zone runner', () => {
    const { db, machineHub, addRunner } = setup();
    addRunner(
      'm-tight',
      caps({
        claude: {
          activeAccountId: 'a1',
          accounts: [acct('a1', { usage: usage([{ id: '5h', usedPercent: 90 }]) })],
        },
      }),
    );
    addRunner(
      'm-healthy',
      caps({
        claude: {
          activeAccountId: 'a2',
          accounts: [acct('a2', { usage: usage([{ id: '5h', usedPercent: 15 }]) })],
        },
      }),
    );
    db.insert(session)
      .values({
        id: 's1',
        teamId: 't1',
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        machineId: 'm-healthy',
        epochCursors: {},
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    const picked = tryWorkerDispatchRunner(
      { db, machineHub: machineHub as never, teamId: 't1' },
      undefined,
      { runtime: 'claude', model: 'claude-sonnet-4-6', now: NOW },
    );
    expect(picked.kind).toBe('selected');
    if (picked.kind === 'selected') expect(picked.runner.id).toBe('m-healthy');
  });

  test('preserves warm affinity unless warm runner is in reserve zone while cold runner has headroom', () => {
    const { db, machineHub, addRunner } = setup();
    addRunner(
      'm-warm',
      caps(
        {
          claude: {
            activeAccountId: 'aw',
            accounts: [acct('aw', { usage: usage([{ id: '5h', usedPercent: 75 }]) })],
          },
        },
        { cachedProjectIds: ['proj-1'] },
      ),
    );
    addRunner(
      'm-cold',
      caps({
        claude: {
          activeAccountId: 'ac',
          accounts: [acct('ac', { usage: usage([{ id: '5h', usedPercent: 10 }]) })],
        },
      }),
    );
    db.insert(session)
      .values({
        id: 'sw1',
        teamId: 't1',
        kind: 'worker',
        runtime: 'claude',
        status: 'active',
        machineId: 'm-warm',
        epochCursors: {},
        createdAt: NOW,
        updatedAt: NOW,
      })
      .run();
    const warm = tryWorkerDispatchRunner(
      { db, machineHub: machineHub as never, teamId: 't1' },
      undefined,
      { runtime: 'claude', model: 'claude-sonnet-4-6', projectId: 'proj-1', now: NOW },
    );
    expect(warm.kind).toBe('selected');
    if (warm.kind === 'selected') expect(warm.runner.id).toBe('m-warm');

    db.update(machine)
      .set({
        capabilities: caps(
          {
            claude: {
              activeAccountId: 'aw',
              accounts: [acct('aw', { usage: usage([{ id: '5h', usedPercent: 90 }]) })],
            },
          },
          { cachedProjectIds: ['proj-1'] },
        ),
      })
      .where(eq(machine.id, 'm-warm'))
      .run();
    const spilled = tryWorkerDispatchRunner(
      { db, machineHub: machineHub as never, teamId: 't1' },
      undefined,
      { runtime: 'claude', model: 'claude-sonnet-4-6', projectId: 'proj-1', now: NOW },
    );
    expect(spilled.kind).toBe('selected');
    if (spilled.kind === 'selected') expect(spilled.runner.id).toBe('m-cold');
  });
});
