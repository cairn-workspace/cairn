import { eq } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { bootServer, insertMachine } from './helpers.js';

const OWNER_TOKEN = 'owner-token-suspended';
const GOOGLE_DISABLED =
  '403 PERMISSION_DENIED: This service has been disabled in this account for violation of Terms of Service. Please submit an appeal at https://antigravity.google.com/appeal';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const ownerHeaders = { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };

test('a turn Google refused because it disabled the account marks that account disabled, and the next task runs on the other one', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  disposables.push(() => s.dispose());
  await s.app.request(`/api/teams/${s.team.id}`, {
    method: 'PATCH',
    headers: ownerHeaders,
    body: JSON.stringify({ automaticAccountSwitching: true }),
  });
  const machineId = insertMachine(s, { name: 'mac-mini' });
  const token = `machine-token-${machineId}`;
  s.db
    .update(machineTable)
    .set({
      tokenHash: sha256Hex(token),
      capabilities: {
        mcpServers: [],
        skills: [],
        runnerProtocolVersion: 6,
        accounts: {
          antigravity: {
            activeAccountId: 'acct_b',
            accounts: [
              { id: 'acct_b', label: 'b@example.com', state: 'signed-in', paused: false },
              { id: 'acct_a', label: 'a@example.com', state: 'signed-in', paused: false },
            ],
          },
        },
      },
    })
    .where(eq(machineTable.id, machineId))
    .run();
  const sent: Array<Record<string, unknown>> = [];
  disposables.push(
    s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      sent.push({ ...frame });
    }),
  );

  const dispatch = async (clientMessageId: string) => {
    const res = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        machineId,
        runtime: 'antigravity',
        prompt: 'Say hi',
        cwd: '/tmp/suspended',
        clientMessageId,
      }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as {
      workerSessionId: string;
      session: { account?: { accountId: string } | null };
    };
  };

  const first = await dispatch('suspended-1');
  expect(first.session.account?.accountId).toBe('acct_b');
  const machineHeaders = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  await s.app.request(`/api/machine/oar/sessions/${first.workerSessionId}/status`, {
    method: 'POST',
    headers: machineHeaders,
    body: JSON.stringify({ sessionId: first.workerSessionId, runEpoch: 1, status: 'active' }),
  });
  const append = await s.app.request(`/api/machine/oar/sessions/${first.workerSessionId}/append`, {
    method: 'POST',
    headers: machineHeaders,
    body: JSON.stringify({
      sessionId: first.workerSessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'error',
          payload: {
            event: 'turn_ended',
            outcome: 'failed',
            failure: 'auth',
            reason: GOOGLE_DISABLED,
          },
        },
      ],
    }),
  });
  expect(append.status).toBe(200);

  expect(sent.filter((frame) => frame.type === 'machine.account.patch')).toEqual([
    expect.objectContaining({
      accountId: 'acct_b',
      suspended: { appealUrl: 'https://antigravity.google.com/appeal' },
    }),
  ]);
  const machines = (await (
    await s.app.request(`/api/teams/${s.team.id}/machines`, { headers: ownerHeaders })
  ).json()) as Array<{
    id: string;
    capabilities: {
      accounts: {
        antigravity: { accounts: Array<{ id: string; state: string; appealUrl?: string }> };
      };
    };
  }>;
  const accounts = machines.find((row) => row.id === machineId)?.capabilities.accounts.antigravity
    .accounts;
  expect(accounts?.find((account) => account.id === 'acct_b')).toMatchObject({
    state: 'suspended',
    appealUrl: 'https://antigravity.google.com/appeal',
  });

  const second = await dispatch('suspended-2');
  expect(second.session.account?.accountId).toBe('acct_a');
});
