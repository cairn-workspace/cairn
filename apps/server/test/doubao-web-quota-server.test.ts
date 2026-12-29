import { type MachineCapabilities, RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { machine } from '../src/db/schema.js';
import { startMachineAccountLogin } from '../src/services/machines/machine-account-login.js';
import { ensureFreshAntigravityQuota } from '../src/services/machines/machine-account-quota-ensure-fresh.js';
import { SERVER_HOST_MACHINE_ID } from '../src/services/machines/server-host-accounts-types.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function makeCaps(opts: { agy?: boolean; doubao?: boolean }): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    accounts: {
      ...(opts.agy
        ? {
            antigravity: {
              activeAccountId: 'agy1',
              accounts: [{ id: 'agy1', label: 'Agy', state: 'signed-in' as const, paused: false }],
            },
          }
        : {}),
      ...(opts.doubao
        ? {
            doubao: {
              activeAccountId: 'db1',
              accounts: [
                { id: 'db1', label: 'Doubao', state: 'signed-in' as const, paused: false },
              ],
            },
          }
        : {}),
    },
  } as MachineCapabilities;
}

describe('doubao web_quota server routing and ensure-fresh fanout', () => {
  test('ensure-fresh without vendor schedules both antigravity and doubao and honors explicit vendor doubao', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());

    const mBoth = insertMachine(s, {
      name: 'm-both',
      capabilities: makeCaps({ agy: true, doubao: true }),
    });
    const mDoubao = insertMachine(s, {
      name: 'm-doubao',
      capabilities: makeCaps({ doubao: true }),
    });

    const framesByMachine = new Map<string, unknown[]>();
    const fakeHub = {
      isConnected: () => true,
      sendToMachine: (id: string, ev: unknown) => {
        const list = framesByMachine.get(id) ?? [];
        list.push(ev);
        framesByMachine.set(id, list);
        return true;
      },
    };

    const allRes = ensureFreshAntigravityQuota(
      { db: s.db, machineHub: fakeHub },
      { teamId: s.team.id },
    );
    expect(allRes.dispatched).toBe(2);
    expect(framesByMachine.get(mBoth)).toEqual([
      { type: 'machine.account.ensure_quota_fresh', vendor: 'antigravity', trigger: 'panel_open' },
      { type: 'machine.account.ensure_quota_fresh', vendor: 'doubao', trigger: 'panel_open' },
    ]);
    expect(framesByMachine.get(mDoubao)).toEqual([
      { type: 'machine.account.ensure_quota_fresh', vendor: 'doubao', trigger: 'panel_open' },
    ]);

    framesByMachine.clear();
    const dbOnly = ensureFreshAntigravityQuota(
      { db: s.db, machineHub: fakeHub },
      { teamId: s.team.id, vendor: 'doubao', trigger: 'manual_refresh' },
    );
    expect(dbOnly.dispatched).toBe(2);
    expect(framesByMachine.get(mBoth)).toEqual([
      { type: 'machine.account.ensure_quota_fresh', vendor: 'doubao', trigger: 'manual_refresh' },
    ]);
    expect(framesByMachine.get(mDoubao)).toEqual([
      { type: 'machine.account.ensure_quota_fresh', vendor: 'doubao', trigger: 'manual_refresh' },
    ]);
  });

  test('startMachineAccountLogin forwards mode web_quota on server-host branch', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const startLogin = vi.fn(() => ({ loginId: 'srv-login-1' }));
    const res = startMachineAccountLogin(
      {
        db: s.db,
        machineHub: s.machineHub,
        serverAccounts: { startLogin } as never,
      },
      {
        teamId: s.team.id,
        machineId: SERVER_HOST_MACHINE_ID,
        vendor: 'doubao',
        accountId: 'acct_db1',
        mode: 'web_quota',
      },
    );
    expect(res).toEqual({ loginId: 'srv-login-1' });
    expect(startLogin).toHaveBeenCalledWith({
      teamId: s.team.id,
      vendor: 'doubao',
      accountId: 'acct_db1',
      mode: 'web_quota',
    });
    expect(s.db.select().from(machine).where(eq(machine.teamId, s.team.id)).all()).toEqual([]);
  });
});
