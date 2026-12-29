import {
  type MachineCapabilities,
  type MachineStreamEvent,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { SERVER_HOST_MACHINE_ID } from '../src/services/machines/server-host-accounts-types.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-quota-ensure';
const authHeaders = {
  authorization: `Bearer ${OWNER_TOKEN}`,
  'content-type': 'application/json',
};

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function agyCaps(accountCount: number): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    accounts: {
      antigravity: {
        activeAccountId: accountCount > 0 ? 'acct-1' : undefined,
        accounts: Array.from({ length: accountCount }, (_, index) => ({
          id: `acct-${index + 1}`,
          label: `Account ${index + 1}`,
          state: 'signed-in' as const,
          paused: false,
          usage: {
            windows: [{ id: 'gemini-5h', name: 'Gemini 5h', usedPercent: 20 }],
            updatedAt: 1_700_000_000_000,
          },
        })),
      },
    },
  } as MachineCapabilities;
}

function doubaoCaps(accountCount: number): MachineCapabilities {
  return {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    accounts: {
      doubao: {
        activeAccountId: accountCount > 0 ? 'db-1' : undefined,
        accounts: Array.from({ length: accountCount }, (_, index) => ({
          id: `db-${index + 1}`,
          label: `Doubao ${index + 1}`,
          state: 'signed-in' as const,
          paused: false,
        })),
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

function postEnsure(
  s: ReturnType<typeof bootServer>,
  body?: unknown,
  teamId: string = s.team.id,
  authed = true,
) {
  return s.app.request(`/api/teams/${teamId}/accounts/quota/ensure-fresh`, {
    method: 'POST',
    headers: authed ? authHeaders : { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe('POST /api/teams/:id/accounts/quota/ensure-fresh', () => {
  it('fans out unscoped without vendor to connected machines with quota accounts and skips offline or quota-free machines', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const withAgy = insertMachine(s, { name: 'agy-mac', capabilities: agyCaps(2) });
    const offline = insertMachine(s, { name: 'offline-agy', capabilities: agyCaps(1) });
    const noAgy = insertMachine(s, { name: 'no-agy', capabilities: agyCaps(0) });
    const noCaps = insertMachine(s, { name: 'no-caps' });

    const agyFrames = listen(s, withAgy);
    const offlineFrames = listen(s, offline);
    // offline machine has no active stream: revoke the test subscription so isConnected is false
    s.machineHub.revokeMachine(offline);
    const noAgyFrames = listen(s, noAgy);
    const noCapsFrames = listen(s, noCaps);

    const res = await postEnsure(s, {});
    expect(res.status).toBe(202);
    const json = (await res.json()) as { ok: boolean; dispatched: number; machineIds: string[] };
    expect(json).toEqual({ ok: true, dispatched: 1, machineIds: [withAgy] });
    expect(ensureFrames(agyFrames)).toEqual([
      { type: 'machine.account.ensure_quota_fresh', trigger: 'panel_open' },
    ]);
    expect(ensureFrames(offlineFrames)).toHaveLength(0);
    expect(ensureFrames(noAgyFrames)).toHaveLength(0);
    expect(ensureFrames(noCapsFrames)).toHaveLength(0);
  });

  it('honors explicit machineIds (including empty list) and passes trigger through', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const m1 = insertMachine(s, { name: 'm1', capabilities: agyCaps(0) });
    const m2 = insertMachine(s, { name: 'm2', capabilities: agyCaps(1) });
    const f1 = listen(s, m1);
    const f2 = listen(s, m2);

    const empty = await postEnsure(s, { machineIds: [] });
    expect(empty.status).toBe(202);
    expect(await empty.json()).toEqual({ ok: true, dispatched: 0, machineIds: [] });
    expect(ensureFrames(f1)).toHaveLength(0);
    expect(ensureFrames(f2)).toHaveLength(0);

    const res = await postEnsure(s, {
      machineIds: [m1, m1, 'machine-missing-from-team'],
      trigger: 'tray_open',
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, dispatched: 1, machineIds: [m1] });
    expect(ensureFrames(f1)).toEqual([
      { type: 'machine.account.ensure_quota_fresh', trigger: 'tray_open' },
    ]);
    expect(ensureFrames(f2)).toHaveLength(0);
  });

  it('skips retired machines and server-host machine id even when connected and explicitly requested', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const retired = insertMachine(s, { name: 'retired', capabilities: agyCaps(1) });
    const serverHost = insertMachine(s, { name: 'srv-host', capabilities: agyCaps(1) });
    s.db
      .update(machineTable)
      .set({ retiredAt: Date.now() })
      .where(eq(machineTable.id, retired))
      .run();
    s.db
      .update(machineTable)
      .set({ id: SERVER_HOST_MACHINE_ID })
      .where(eq(machineTable.id, serverHost))
      .run();

    const retiredFrames = listen(s, retired);
    const serverFrames = listen(s, SERVER_HOST_MACHINE_ID);

    const auto = await postEnsure(s, {});
    expect(auto.status).toBe(202);
    expect(await auto.json()).toEqual({ ok: true, dispatched: 0, machineIds: [] });

    const explicit = await postEnsure(s, {
      machineIds: [retired, SERVER_HOST_MACHINE_ID],
      trigger: 'manual_refresh',
    });
    expect(explicit.status).toBe(202);
    expect(await explicit.json()).toEqual({ ok: true, dispatched: 0, machineIds: [] });
    expect(ensureFrames(retiredFrames)).toHaveLength(0);
    expect(ensureFrames(serverFrames)).toHaveLength(0);
  });

  it('rejects unauthenticated callers and unknown team ids without sending any frames', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const m1 = insertMachine(s, { name: 'secure', capabilities: agyCaps(1) });
    const frames = listen(s, m1);

    const unauth = await postEnsure(s, {}, s.team.id, false);
    expect(unauth.status).toBe(401);

    const wrongTeam = await postEnsure(s, {}, 'team-does-not-exist');
    expect(wrongTeam.status).toBe(404);
    expect(ensureFrames(frames)).toHaveLength(0);
  });

  it('rejects invalid triggers, non-array machineIds and more than 32 machineIds with 400', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const m1 = insertMachine(s, { name: 'strict', capabilities: agyCaps(1) });
    const frames = listen(s, m1);

    expect((await postEnsure(s, { trigger: 'exhausted' })).status).toBe(400);
    expect((await postEnsure(s, { machineIds: 'not-an-array' })).status).toBe(400);
    expect(
      (await postEnsure(s, { machineIds: Array.from({ length: 33 }, (_, i) => `m-${i}`) })).status,
    ).toBe(400);
    expect(ensureFrames(frames)).toHaveLength(0);
  });

  it('honors HTTP accountIds scope on the wire, keeps siblings idle, and bounds list size and emptiness', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const m1 = insertMachine(s, { name: 'm1', capabilities: agyCaps(3) });
    const m2 = insertMachine(s, { name: 'm2', capabilities: agyCaps(3) });
    const f1 = listen(s, m1);
    const f2 = listen(s, m2);

    const empty = await postEnsure(s, { machineIds: [m1], accountIds: [] });
    expect(empty.status).toBe(202);
    expect(await empty.json()).toEqual({ ok: true, dispatched: 0, machineIds: [] });

    const res = await postEnsure(s, {
      machineIds: [m1],
      accountIds: ['acct-2', 'acct-2'],
      trigger: 'panel_open',
    });
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ ok: true, dispatched: 1, machineIds: [m1] });
    expect(ensureFrames(f1)).toEqual([
      {
        type: 'machine.account.ensure_quota_fresh',
        trigger: 'panel_open',
        accountIds: ['acct-2'],
      },
    ]);
    expect(ensureFrames(f2)).toHaveLength(0);

    const over = await postEnsure(s, {
      machineIds: [m1],
      accountIds: Array.from({ length: 65 }, (_, i) => `acct-${i}`),
    });
    expect(over.status).toBe(400);
    expect(ensureFrames(f2)).toHaveLength(0);
  });

  it('scopes vendor=doubao to Doubao machines, fans out unscoped to Doubao-only machines, and rejects unknown vendor', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const doubaoOnly = insertMachine(s, { name: 'doubao-only', capabilities: doubaoCaps(1) });
    const agyOnly = insertMachine(s, { name: 'agy-only', capabilities: agyCaps(1) });
    const dbFrames = listen(s, doubaoOnly);
    const agyFrames = listen(s, agyOnly);

    const scoped = await postEnsure(s, { vendor: 'doubao', trigger: 'panel_open' });
    expect(scoped.status).toBe(202);
    expect(await scoped.json()).toEqual({ ok: true, dispatched: 1, machineIds: [doubaoOnly] });
    expect(ensureFrames(dbFrames)).toEqual([
      { type: 'machine.account.ensure_quota_fresh', vendor: 'doubao', trigger: 'panel_open' },
    ]);
    expect(ensureFrames(agyFrames)).toHaveLength(0);

    const unscoped = await postEnsure(s, { trigger: 'tray_open' });
    expect(unscoped.status).toBe(202);
    const unscopedJson = (await unscoped.json()) as {
      dispatched: number;
      machineIds: string[];
    };
    expect(unscopedJson.dispatched).toBe(2);
    expect(new Set(unscopedJson.machineIds)).toEqual(new Set([doubaoOnly, agyOnly]));
    expect(ensureFrames(dbFrames)).toHaveLength(2);
    expect(ensureFrames(dbFrames)[1]).toEqual({
      type: 'machine.account.ensure_quota_fresh',
      trigger: 'tray_open',
    });
    expect(ensureFrames(agyFrames)).toHaveLength(1);
    expect(ensureFrames(agyFrames)[0]).toEqual({
      type: 'machine.account.ensure_quota_fresh',
      trigger: 'tray_open',
    });

    expect((await postEnsure(s, { vendor: 'codebuddy' })).status).toBe(400);
    expect(ensureFrames(dbFrames)).toHaveLength(2);
  });
});
