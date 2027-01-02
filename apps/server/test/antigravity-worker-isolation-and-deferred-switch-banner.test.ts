import type { MachineCapabilities, MachineStreamEvent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, session } from '../src/db/schema.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  type TestServer,
} from './helpers.js';

const OWNER_TOKEN = 'test-owner-token-7879';
const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) {
    disposables.pop()?.();
  }
});

function ownerHeaders(): Record<string, string> {
  return {
    authorization: `Bearer ${OWNER_TOKEN}`,
    'content-type': 'application/json',
  };
}

function registerMachineWithToken(
  s: TestServer,
  name: string,
  capabilities: MachineCapabilities,
): { machineId: string; token: string } {
  const machineId = insertMachine(s, { name, capabilities });
  const token = machineToken(s, machineId);
  return { machineId, token };
}

async function appendRecords(
  s: TestServer,
  token: string,
  sessionId: string,
  runEpoch: number,
  records: Array<Record<string, unknown>>,
): Promise<Response> {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({ sessionId, runEpoch, records }),
  });
}

async function reportStatus(
  s: TestServer,
  token: string,
  sessionId: string,
  runEpoch: number,
  status: string,
  runtimeSessionId?: string,
): Promise<Response> {
  return s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
    method: 'POST',
    headers: machineHeaders(token),
    body: JSON.stringify({
      sessionId,
      runEpoch,
      status,
      ...(runtimeSessionId !== undefined ? { runtimeSessionId } : {}),
    }),
  });
}

function readCoordinatorAccountSwitchedNotices(s: TestServer): Array<Record<string, unknown>> {
  return s.db
    .select()
    .from(chiefMessage)
    .all()
    .map((r) => {
      try {
        return JSON.parse(String(r.content)) as Record<string, unknown>;
      } catch {
        return null;
      }
    })
    .filter((c): c is Record<string, unknown> => c !== null && c.kind === 'account_switched');
}

describe('worker Antigravity isolation and deferred account-switch banner (#7879)', () => {
  test('rejects Antigravity worker dispatch when runner only reports host logged_in without managed accounts', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const hostOnlyCaps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runtimes: [
        {
          runtime: 'antigravity',
          installState: 'available',
          authState: 'logged_in',
          installable: false,
          probedAt: Date.now(),
        },
      ],
      accounts: {},
    };
    const { machineId } = registerMachineWithToken(s, 'host-only-agy', hostOnlyCaps);
    const dispatched: MachineStreamEvent[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      dispatched.push(ev);
    });
    disposables.push(release);

    const res = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'antigravity',
        prompt: 'Must not fall back to host terminal account',
        clientMessageId: 'msg-7879-host-only',
      }),
    });
    expect(res.status).toBe(409);
    expect(dispatched).toHaveLength(0);
  });

  test('selects explicit managed accountId for Antigravity worker dispatch', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const managedCaps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runtimes: [
        {
          runtime: 'antigravity',
          installState: 'available',
          authState: 'logged_in',
          installable: false,
          probedAt: Date.now(),
        },
      ],
      accounts: {
        antigravity: {
          activeAccountId: 'agy-managed-1',
          accounts: [
            {
              id: 'agy-managed-1',
              label: 'AGY Managed 1',
              state: 'signed-in',
              paused: false,
            },
          ],
        },
      },
    };
    const { machineId } = registerMachineWithToken(s, 'managed-agy', managedCaps);
    const dispatched: MachineStreamEvent[] = [];
    const release = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      dispatched.push(ev);
    });
    disposables.push(release);

    const res = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'antigravity',
        prompt: 'Use explicit managed account',
        clientMessageId: 'msg-7879-managed',
      }),
    });
    expect(res.status).toBe(200);
    const frame = dispatched.find((e) => e.type === 'oar.worker');
    expect(frame && 'accountId' in frame ? frame.accountId : undefined).toBe('agy-managed-1');
  });

  test('suppresses premature account_switched banner when destination immediately hits 429 and all candidates are exhausted', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });

    const caps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runtimes: [
        {
          runtime: 'antigravity',
          installState: 'available',
          authState: 'logged_in',
          installable: false,
          probedAt: Date.now(),
        },
      ],
      accounts: {
        antigravity: {
          activeAccountId: 'acct-1',
          accounts: [
            {
              id: 'acct-1',
              label: 'AGY One',
              state: 'signed-in',
              paused: false,
              usage: { updatedAt: Date.now(), windows: [] },
            },
            {
              id: 'acct-2',
              label: 'AGY Two',
              state: 'signed-in',
              paused: false,
              usage: { updatedAt: Date.now(), windows: [] },
            },
          ],
        },
      },
    };
    const { machineId, token } = registerMachineWithToken(s, 'agy-2accts', caps);

    const dispatched: MachineStreamEvent[] = [];
    const releaseMachine = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      dispatched.push(ev);
    });
    disposables.push(releaseMachine);

    const teamEvents: Array<Record<string, unknown>> = [];
    const releaseTeam = s.hub.subscribe(s.team.id, {
      nextSeq: () => 1,
      send: async (ev) => {
        teamEvents.push(Object.fromEntries(Object.entries(ev)));
      },
    });
    disposables.push(releaseTeam);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'antigravity',
        prompt: 'Verify deferred banner on immediate 429',
        clientMessageId: 'msg-7879-exhaust',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };

    await reportStatus(s, token, sessionId, 1, 'active', 'ses_agy_1');
    await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: {
          failure: 'rate_limited',
          reason: '429 Too Many Requests on acct-1',
          providerId: 'antigravity',
        },
      },
    ]);
    await reportStatus(s, token, sessionId, 1, 'rate_limited', 'ses_agy_1');

    const epoch2Frame = dispatched.find(
      (e) => e.type === 'oar.worker' && e.sessionId === sessionId && e.runEpoch === 2,
    );
    expect(epoch2Frame).toBeDefined();
    expect(epoch2Frame && 'accountId' in epoch2Frame ? epoch2Frame.accountId : undefined).toBe(
      'acct-2',
    );

    expect(readCoordinatorAccountSwitchedNotices(s)).toHaveLength(0);
    expect(teamEvents.some((e) => e.type === 'account_switch' && e.state === 'switched')).toBe(
      false,
    );

    await reportStatus(s, token, sessionId, 2, 'active', 'ses_agy_2');
    await appendRecords(s, token, sessionId, 2, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: {
          failure: 'rate_limited',
          reason: '429 Too Many Requests on acct-2',
          providerId: 'antigravity',
        },
      },
    ]);
    await reportStatus(s, token, sessionId, 2, 'rate_limited', 'ses_agy_2');

    expect(readCoordinatorAccountSwitchedNotices(s)).toHaveLength(0);
    expect(teamEvents.some((e) => e.type === 'account_switch' && e.state === 'switched')).toBe(
      false,
    );
    const finalRow = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(finalRow?.status).toBe('rate_limited');
  });

  test('chains A -> B(429) -> C(ok) and emits a single confirmed account_switched banner from A to C once C produces progress', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });

    const caps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runtimes: [
        {
          runtime: 'antigravity',
          installState: 'available',
          authState: 'logged_in',
          installable: false,
          probedAt: Date.now(),
        },
      ],
      accounts: {
        antigravity: {
          activeAccountId: 'acct-1',
          accounts: [
            {
              id: 'acct-1',
              label: 'AGY One',
              state: 'signed-in',
              paused: false,
              usage: { updatedAt: Date.now(), windows: [] },
            },
            {
              id: 'acct-2',
              label: 'AGY Two',
              state: 'signed-in',
              paused: false,
              usage: { updatedAt: Date.now(), windows: [] },
            },
            {
              id: 'acct-3',
              label: 'AGY Three',
              state: 'signed-in',
              paused: false,
              usage: { updatedAt: Date.now(), windows: [] },
            },
          ],
        },
      },
    };
    const { machineId, token } = registerMachineWithToken(s, 'agy-3accts', caps);

    const dispatched: MachineStreamEvent[] = [];
    const releaseMachine = s.machineHub.subscribeMachine(s.team.id, machineId, (ev) => {
      dispatched.push(ev);
    });
    disposables.push(releaseMachine);

    const teamEvents: Array<Record<string, unknown>> = [];
    const releaseTeam = s.hub.subscribe(s.team.id, {
      nextSeq: () => 1,
      send: async (ev) => {
        teamEvents.push(Object.fromEntries(Object.entries(ev)));
      },
    });
    disposables.push(releaseTeam);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'antigravity',
        prompt: 'Verify chained switch banner',
        clientMessageId: 'msg-7879-chain',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };

    await reportStatus(s, token, sessionId, 1, 'active', 'ses_agy_1');
    await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: {
          failure: 'rate_limited',
          reason: '429 on acct-1',
          message: 'Individual quota reached for acct-1',
          providerId: 'antigravity',
        },
      },
    ]);
    await reportStatus(s, token, sessionId, 1, 'rate_limited', 'ses_agy_1');
    expect(readCoordinatorAccountSwitchedNotices(s)).toHaveLength(0);

    await reportStatus(s, token, sessionId, 2, 'active', 'ses_agy_2');
    await appendRecords(s, token, sessionId, 2, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: {
          failure: 'rate_limited',
          reason: '429 on acct-2',
          message: 'Daily quota exhausted for acct-2',
          providerId: 'antigravity',
        },
      },
    ]);
    await reportStatus(s, token, sessionId, 2, 'rate_limited', 'ses_agy_2');
    expect(readCoordinatorAccountSwitchedNotices(s)).toHaveLength(0);

    const epoch3Frame = dispatched.find(
      (e) => e.type === 'oar.worker' && e.sessionId === sessionId && e.runEpoch === 3,
    );
    expect(epoch3Frame && 'accountId' in epoch3Frame ? epoch3Frame.accountId : undefined).toBe(
      'acct-3',
    );

    await reportStatus(s, token, sessionId, 3, 'active', 'ses_agy_3');
    await appendRecords(s, token, sessionId, 3, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'assistant',
        payload: { text: 'Continuing task on acct-3' },
      },
    ]);

    const notices = readCoordinatorAccountSwitchedNotices(s);
    expect(notices).toHaveLength(0);
    const switchedTeamEvents = teamEvents.filter(
      (e) => e.type === 'account_switch' && e.state === 'switched',
    );
    expect(switchedTeamEvents).toHaveLength(1);
    expect(switchedTeamEvents[0]).toMatchObject({
      fromAccountId: 'acct-1',
      toAccountId: 'acct-3',
      state: 'switched',
    });
  });
});
