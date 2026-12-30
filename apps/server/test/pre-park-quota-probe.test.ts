import {
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineStreamEvent,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import {
  ensureFreshAntigravityQuota,
  schedulePreParkAntigravityQuotaProbe,
} from '../src/services/machines/machine-account-quota-ensure-fresh.js';
import { SERVER_HOST_MACHINE_ID } from '../src/services/machines/server-host-accounts-types.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-pre-park-quota';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function acct(
  id: string,
  opts: {
    state?: MachineAccountEntry['state'];
    paused?: boolean;
    resetsAt?: string;
    omitWindows?: boolean;
  } = {},
): MachineAccountEntry {
  const state = opts.state ?? 'limited';
  return {
    id,
    label: id,
    state,
    paused: opts.paused ?? false,
    ...(opts.omitWindows
      ? {}
      : {
          usage: {
            windows: [
              {
                id: 'gemini-5h',
                name: 'Gemini 5h',
                usedPercent: 100,
                ...(opts.resetsAt !== undefined ? { resetsAt: opts.resetsAt } : {}),
              },
            ],
            updatedAt: 1_700_000_000_000,
          },
        }),
  };
}

function capsFor(
  accounts: MachineAccountEntry[],
  activeAccountId: string | null,
): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    accounts: {
      antigravity: {
        activeAccountId: activeAccountId ?? undefined,
        accounts,
      },
    },
  } as MachineCapabilities;
}

function listen(s: ReturnType<typeof bootServer>, machineId: string): MachineStreamEvent[] {
  const frames: MachineStreamEvent[] = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      frames.push({ ...frame });
    }),
  );
  return frames;
}

function ensureFrames(frames: readonly MachineStreamEvent[]) {
  return frames.filter((frame) => frame.type === 'machine.account.ensure_quota_fresh');
}

describe('pre-park Antigravity quota narrow probe', () => {
  it('probes only the single earliest-reset eligible candidate on its machine', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    const m1 = insertMachine(s, {
      name: 'a-mac',
      capabilities: capsFor(
        [
          acct('a-later', { resetsAt: new Date(now + 2 * 3_600_000).toISOString() }),
          acct('a-elapsed', { resetsAt: new Date(now - 5 * 60_000).toISOString() }),
          acct('a-signed-out', {
            state: 'signed-out',
            resetsAt: new Date(now - 60 * 60_000).toISOString(),
          }),
        ],
        'a-later',
      ),
    });
    const m2 = insertMachine(s, {
      name: 'b-mac',
      capabilities: capsFor(
        [acct('b-later', { resetsAt: new Date(now + 30 * 60_000).toISOString() })],
        'b-later',
      ),
    });
    const f1 = listen(s, m1);
    const f2 = listen(s, m2);

    const res = schedulePreParkAntigravityQuotaProbe(s, { teamId: s.team.id, now });
    expect(res).toEqual({ dispatched: true, machineId: m1, accountId: 'a-elapsed' });
    expect(ensureFrames(f1)).toEqual([
      {
        type: 'machine.account.ensure_quota_fresh',
        vendor: 'antigravity',
        trigger: 'manual_refresh',
        accountIds: ['a-elapsed'],
      },
    ]);
    expect(ensureFrames(f2)).toHaveLength(0);
  });

  it('coalesces repeated probes for 60s per team and resets after the window', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    const m1 = insertMachine(s, {
      name: 'coalesce',
      capabilities: capsFor([acct('c1', { resetsAt: new Date(now - 1000).toISOString() })], 'c1'),
    });
    const f1 = listen(s, m1);

    expect(schedulePreParkAntigravityQuotaProbe(s, { teamId: s.team.id, now }).dispatched).toBe(
      true,
    );
    expect(
      schedulePreParkAntigravityQuotaProbe(s, { teamId: s.team.id, now: now + 59_999 }),
    ).toEqual({
      dispatched: false,
      reason: 'coalesced',
    });
    expect(ensureFrames(f1)).toHaveLength(1);
    expect(
      schedulePreParkAntigravityQuotaProbe(s, { teamId: s.team.id, now: now + 60_000 }).dispatched,
    ).toBe(true);
    expect(ensureFrames(f1)).toHaveLength(2);
  });

  it('skips offline, retired, server-host machines and non-signed-in or paused accounts', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const now = Date.parse('2026-12-28T12:00:00.000Z');
    const offline = insertMachine(s, {
      name: 'offline',
      capabilities: capsFor([acct('off-1')], 'off-1'),
    });
    const retired = insertMachine(s, {
      name: 'retired',
      capabilities: capsFor([acct('ret-1')], 'ret-1'),
    });
    const serverHost = insertMachine(s, {
      name: 'srv',
      capabilities: capsFor([acct('srv-1')], 'srv-1'),
    });
    const ineligible = insertMachine(s, {
      name: 'ineligible',
      capabilities: capsFor(
        [
          acct('paused-1', { paused: true }),
          acct('exp-1', { state: 'expired' }),
          acct('out-1', { state: 'signed-out' }),
        ],
        'paused-1',
      ),
    });
    s.db.update(machineTable).set({ retiredAt: now }).where(eq(machineTable.id, retired)).run();
    s.db
      .update(machineTable)
      .set({ id: SERVER_HOST_MACHINE_ID })
      .where(eq(machineTable.id, serverHost))
      .run();
    const fOff = listen(s, offline);
    const fRet = listen(s, retired);
    const fSrv = listen(s, SERVER_HOST_MACHINE_ID);
    const fInel = listen(s, ineligible);
    s.machineHub.revokeMachine(offline);

    const res = schedulePreParkAntigravityQuotaProbe(s, { teamId: s.team.id, now });
    expect(res).toEqual({ dispatched: false, reason: 'no_candidate' });
    for (const list of [fOff, fRet, fSrv, fInel]) {
      expect(ensureFrames(list)).toHaveLength(0);
    }
  });

  it('prefers the active account when reset timestamps are missing', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const m1 = insertMachine(s, {
      name: 'nulldate',
      capabilities: capsFor(
        [acct('plain-1', { omitWindows: true }), acct('active-1', { omitWindows: true })],
        'active-1',
      ),
    });
    const f1 = listen(s, m1);
    const res = schedulePreParkAntigravityQuotaProbe(s, { teamId: s.team.id, now: Date.now() });
    expect(res).toEqual({ dispatched: true, machineId: m1, accountId: 'active-1' });
    expect(ensureFrames(f1)[0]).toMatchObject({ accountIds: ['active-1'] });
  });

  it('scopes ensureFreshAntigravityQuota to accountIds and treats empty accountIds as a no-op', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const m1 = insertMachine(s, {
      name: 'direct',
      capabilities: capsFor(
        [acct('x1', { state: 'signed-in' }), acct('x2', { state: 'signed-in' })],
        'x1',
      ),
    });
    const f1 = listen(s, m1);

    expect(
      ensureFreshAntigravityQuota(s, { teamId: s.team.id, machineIds: [m1], accountIds: [] }),
    ).toEqual({ ok: true, dispatched: 0, machineIds: [] });
    expect(ensureFrames(f1)).toHaveLength(0);

    expect(
      ensureFreshAntigravityQuota(s, {
        teamId: s.team.id,
        machineIds: [m1],
        accountIds: ['x2', 'x2'],
        vendor: 'antigravity',
        trigger: 'tray_open',
      }),
    ).toEqual({ ok: true, dispatched: 1, machineIds: [m1] });
    expect(ensureFrames(f1)).toEqual([
      {
        type: 'machine.account.ensure_quota_fresh',
        vendor: 'antigravity',
        trigger: 'tray_open',
        accountIds: ['x2'],
      },
    ]);
  });
});
