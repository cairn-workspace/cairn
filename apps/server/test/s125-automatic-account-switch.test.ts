import { RUNNER_PROTOCOL_VERSION } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chiefMessage,
  machine as machineTable,
  type session as sessionTable,
} from '../src/db/schema.js';
import { createSecret } from '../src/services/integrations/secrets.js';
import { acceptRunnerAccountChange } from '../src/services/machines/runner-account-changes.js';
import {
  isRunnerVendorAccountSwitchDestination,
  resolveNextRunnerVendorAccount,
} from '../src/services/machines/runner-account-eligibility.js';
import { evaluateSessionAccountSwitchEligibility } from '../src/services/providers/automatic-account-switch.js';
import {
  bootServer,
  insertMachine,
  machineHeaders,
  machineToken,
  runnerConfirmingAccountChanges,
  type TestServer,
} from './helpers.js';

const OWNER_TOKEN = 'owner-token-s125';
const FIVE_HOURS_MS = 5 * 60 * 60 * 1000;

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function ownerHeaders() {
  return { authorization: `Bearer ${OWNER_TOKEN}`, 'content-type': 'application/json' };
}

async function appendRecords(
  s: TestServer,
  token: string,
  sessionId: string,
  runEpoch: number,
  records: Array<{ oarSeq: number; at: number; kind: string; payload: unknown }>,
) {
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
) {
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

describe('s125 automatic account switching (Orca model)', () => {
  test('team setting automaticAccountSwitching defaults to true and updates via PATCH /api/teams/:id', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const instRes = await s.app.request('/api/instance', { headers: ownerHeaders() });
    expect(instRes.status).toBe(200);
    const instBody = (await instRes.json()) as {
      instance: { automaticAccountSwitching?: boolean };
    };
    expect(instBody.instance.automaticAccountSwitching).toBe(true);

    const badRes = await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: 'yes' }),
    });
    expect(badRes.status).toBe(400);

    const disableRes = await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: false }),
    });
    expect(disableRes.status).toBe(200);
    const disabledTeam = (await disableRes.json()) as { automaticAccountSwitching?: boolean };
    expect(disabledTeam.automaticAccountSwitching).toBe(false);

    const teamsRes = await s.app.request('/api/teams', { headers: ownerHeaders() });
    expect(teamsRes.status).toBe(200);
    const teams = (await teamsRes.json()) as Array<{ automaticAccountSwitching?: boolean }>;
    expect(teams[0]?.automaticAccountSwitching).toBe(false);

    const enableRes = await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });
    expect(enableRes.status).toBe(200);
    const enabledTeam = (await enableRes.json()) as { automaticAccountSwitching?: boolean };
    expect(enabledTeam.automaticAccountSwitching).toBe(true);
  });

  test('with automaticAccountSwitching off, confirmed 429 parks session as rate_limited without switching accounts', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const offRes = await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: false }),
    });
    expect(offRes.status).toBe(200);

    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: 6,
          accounts: {
            opencode: {
              activeAccountId: 'acct-1',
              accounts: [
                { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const sentFrames: Array<Record<string, unknown>> = [];
    const rel = s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      sentFrames.push(frame as unknown as Record<string, unknown>);
    });
    disposables.push(rel);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'opencode',
        prompt: 'Run opencode check',
        cwd: '/tmp/s125-off',
        clientMessageId: 's125-off-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const dispatched = (await dispatchRes.json()) as { workerSessionId: string };
    const sessionId = dispatched.workerSessionId;

    await reportStatus(s, token, sessionId, 1, 'active', 'ses_oc_1');
    const appRes = await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'quota',
          status: 429,
          reason: 'Rate limit exceeded (429 Too Many Requests): usage limit reached',
        },
      },
    ]);
    expect(appRes.status).toBe(200);

    const stRes = await reportStatus(s, token, sessionId, 1, 'failed', 'ses_oc_1');
    expect(stRes.status).toBe(200);
    const stBody = (await stRes.json()) as {
      session: { status: string; runEpoch: number };
    };
    expect(stBody.session.status).toBe('rate_limited');
    expect(stBody.session.runEpoch).toBe(1);

    expect(sentFrames.some((f) => f.type === 'machine.account.set_active')).toBe(false);

    const recRes = await s.app.request(
      `/api/oar/sessions/${sessionId}/records?viewKind=worker&limit=50`,
      { headers: ownerHeaders() },
    );
    const recBody = (await recRes.json()) as {
      records: Array<{ kind: string; payload: Record<string, unknown> }>;
    };
    expect(
      recBody.records.some((r) => r.kind === 'lifecycle' && r.payload?.event === 'account_switch'),
    ).toBe(false);
  });

  test('usage percentage warnings (e.g. 90% used) never trigger automatic account switching', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });

    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: 6,
          accounts: {
            opencode: {
              activeAccountId: 'acct-1',
              accounts: [
                {
                  id: 'acct-1',
                  label: 'OpenCode 1',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: Date.now(),
                    windows: [{ name: '5h', usedPercent: 92 }],
                  },
                },
                { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const sentFrames: Array<Record<string, unknown>> = [];
    const rel = s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      sentFrames.push(frame as unknown as Record<string, unknown>);
    });
    disposables.push(rel);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'opencode',
        prompt: 'Normal turn at 92% usage',
        cwd: '/tmp/s125-pct',
        clientMessageId: 's125-pct-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };

    await reportStatus(s, token, sessionId, 1, 'active', 'ses_pct_1');
    await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'usage',
        payload: { input: 92000, output: 1000, contextTokens: 93000, contextWindow: 100000 },
      },
      {
        oarSeq: 1,
        at: Date.now(),
        kind: 'assistant',
        payload: { text: 'Completed normally at 92%' },
      },
    ]);
    const stRes = await reportStatus(s, token, sessionId, 1, 'completed', 'ses_pct_1');
    expect(stRes.status).toBe(200);
    expect(sentFrames.some((f) => f.type === 'machine.account.set_active')).toBe(false);
  });

  test('with automaticAccountSwitching on, confirmed 429 waits for turn end, skips paused/cooldown/exhausted accounts, puts old account in 5h cooldown, switches active, restarts session on next account, and emits stream events', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });

    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const now = Date.now();
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: 6,
          accounts: {
            opencode: {
              activeAccountId: 'acct-1',
              accounts: [
                { id: 'acct-1', label: 'OpenCode Primary', state: 'signed-in', paused: false },
                { id: 'acct-paused', label: 'OpenCode Paused', state: 'signed-in', paused: true },
                {
                  id: 'acct-cooldown',
                  label: 'OpenCode Cooldown',
                  state: 'signed-in',
                  paused: false,
                  cooldownUntil: now + 2 * 60 * 60 * 1000,
                },
                {
                  id: 'acct-noquota',
                  label: 'OpenCode Exhausted',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: now,
                    windows: [
                      {
                        name: '5h',
                        usedPercent: 100,
                        resetsAt: new Date(now + 3600_000).toISOString(),
                      },
                    ],
                  },
                },
                { id: 'acct-2', label: 'OpenCode Backup', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const sentFrames: Array<Record<string, unknown>> = [];
    const relMachine = s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      sentFrames.push(frame as unknown as Record<string, unknown>);
    });
    disposables.push(relMachine);

    const teamEvents: Array<Record<string, unknown>> = [];
    const relTeam = s.hub.subscribe(s.team.id, {
      nextSeq: () => 1,
      send: async (ev) => {
        teamEvents.push(ev as unknown as Record<string, unknown>);
      },
    });
    disposables.push(relTeam);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'opencode',
        prompt: 'Compute fibonacci(10) and write answer',
        cwd: '/tmp/s125-on',
        clientMessageId: 's125-on-1',
      }),
    });
    expect(dispatchRes.status).toBe(200);
    const dispatched = (await dispatchRes.json()) as {
      workerSessionId: string;
      session: { account?: { vendor: string; accountId: string } | null };
    };
    const sessionId = dispatched.workerSessionId;
    expect(dispatched.session.account).toEqual({ vendor: 'opencode', accountId: 'acct-1' });

    await reportStatus(s, token, sessionId, 1, 'active', 'ses_oc_turn1');
    sentFrames.length = 0;

    // 429 error arrives mid-turn via /append: must NOT switch until /status signals turn end.
    const appendRes = await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: {
          event: 'turn_ended',
          outcome: 'failed',
          failure: 'quota',
          status: 429,
          reason: '429 Too Many Requests: usage limit reached',
        },
      },
    ]);
    if (appendRes.status !== 200) console.error('APPEND_500_BODY:', await appendRes.clone().text());
    expect(appendRes.status).toBe(200);
    expect(sentFrames.some((f) => f.type === 'machine.account.set_active')).toBe(false);
    expect(
      teamEvents.some(
        (e) =>
          e.type === 'account_switch' && e.state === 'switching' && e.fromAccountId === 'acct-1',
      ),
    ).toBe(true);

    // Current turn ends via /status: automatic switch now executes!
    const beforeSwitch = Date.now();
    const statusRes = await reportStatus(s, token, sessionId, 1, 'failed', 'ses_oc_turn1');
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as {
      session: {
        status: string;
        runEpoch: number;
        account?: { vendor: string; accountId: string } | null;
      };
    };
    expect(statusBody.session.runEpoch).toBe(2);
    expect(statusBody.session.status).toBe('opening');
    expect(statusBody.session.account).toEqual({ vendor: 'opencode', accountId: 'acct-2' });

    // 1. Old account put in 5h cooldown and marked limited on runner & server
    const patchFrame = sentFrames.find(
      (f) => f.type === 'machine.account.patch' && f.accountId === 'acct-1',
    );
    expect(patchFrame).toBeDefined();
    expect(Number(patchFrame?.cooldownUntil)).toBeGreaterThanOrEqual(
      beforeSwitch + FIVE_HOURS_MS - 1_000,
    );
    expect(Number(patchFrame?.limitedUntil)).toBeGreaterThanOrEqual(
      beforeSwitch + FIVE_HOURS_MS - 1_000,
    );

    // 2. Next eligible account acct-2 made active (skipping paused, cooldown, and 100% exhausted)
    expect(sentFrames).toContainEqual({
      type: 'machine.account.set_active',
      vendor: 'opencode',
      accountId: 'acct-2',
    });

    const machineRow = s.db
      .select({ capabilities: machineTable.capabilities })
      .from(machineTable)
      .where(eq(machineTable.id, machineId))
      .get();
    const ocState = machineRow?.capabilities?.accounts?.opencode;
    expect(ocState?.activeAccountId).toBe('acct-2');
    const storedAcct1 = ocState?.accounts.find((a) => a.id === 'acct-1');
    expect(storedAcct1?.state).toBe('limited');
    expect(storedAcct1?.cooldownUntil).toBeGreaterThanOrEqual(beforeSwitch + FIVE_HOURS_MS - 1_000);

    // 3. Affected session restarted at runEpoch 2 on acct-2 with original prompt preserved
    const workerFrame = sentFrames.find(
      (f) => f.type === 'oar.worker' && f.sessionId === sessionId && f.runEpoch === 2,
    );
    expect(workerFrame).toBeDefined();
    expect(workerFrame?.accountId).toBe('acct-2');
    expect(String(workerFrame?.prompt)).toContain('Compute fibonacci(10) and write answer');

    // 4. Session stream contains the `account_switch` switched lifecycle record, and epoch 2 continues cleanly
    await reportStatus(s, token, sessionId, 2, 'active', 'ses_oc_turn2');
    const epoch2Append = await appendRecords(s, token, sessionId, 2, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'assistant',
        payload: { text: 'fibonacci(10) = 55' },
      },
    ]);
    expect(epoch2Append.status).toBe(200);
    const epoch2Done = await reportStatus(s, token, sessionId, 2, 'completed', 'ses_oc_turn2');
    expect(epoch2Done.status).toBe(200);

    const recordsRes = await s.app.request(
      `/api/oar/sessions/${sessionId}/records?viewKind=worker&limit=50`,
      { headers: ownerHeaders() },
    );
    expect(recordsRes.status).toBe(200);
    const recordsBody = (await recordsRes.json()) as {
      records: Array<{ runEpoch: number; kind: string; payload: Record<string, unknown> }>;
    };
    const switchRecord = recordsBody.records.find(
      (r) => r.kind === 'lifecycle' && r.payload?.event === 'account_switch',
    );
    expect(switchRecord).toBeDefined();
    expect(switchRecord?.payload).toMatchObject({
      event: 'account_switch',
      state: 'switched',
      vendor: 'opencode',
      fromAccountId: 'acct-1',
      toAccountId: 'acct-2',
      automatic: true,
    });

    // 5. Team SSE stream & Coordinator thread record the switch
    expect(
      teamEvents.some(
        (e) =>
          e.type === 'account_switch' &&
          e.state === 'switched' &&
          e.fromAccountId === 'acct-1' &&
          e.toAccountId === 'acct-2' &&
          e.automatic === true,
      ),
    ).toBe(true);

    const sysRows = s.db.select().from(chiefMessage).all();
    const coordNotice = sysRows
      .map((r) => {
        try {
          return JSON.parse(String(r.content)) as Record<string, unknown>;
        } catch {
          return null;
        }
      })
      .find((c) => c?.kind === 'account_switched');
    expect(coordNotice).toMatchObject({
      kind: 'account_switched',
      machineId,
      vendor: 'opencode',
      fromLabel: 'OpenCode Primary',
      toLabel: 'OpenCode Backup',
      automatic: true,
      moved: 1,
    });
  });

  test('aborts automatic switch when the owner manually changed the active account selection meanwhile', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });

    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
          accounts: {
            opencode: {
              activeAccountId: 'acct-1',
              accounts: [
                { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
                { id: 'acct-3', label: 'OpenCode 3', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const runner = runnerConfirmingAccountChanges(s, machineId);
    const sentFrames = runner.frames as unknown as Array<Record<string, unknown>>;
    disposables.push(runner.release);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'opencode',
        prompt: 'Task interrupted by manual account change',
        cwd: '/tmp/s125-abort',
        clientMessageId: 's125-abort-1',
      }),
    });
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };

    await reportStatus(s, token, sessionId, 1, 'active', 'ses_abort_1');
    await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: { failure: 'quota', status: 429, reason: '429 usage limit reached' },
      },
    ]);

    // Meanwhile, before the turn finishes, the owner manually selects acct-3 (with default 'ask' policy).
    const manualRes = await s.app.request(
      `/api/teams/${s.team.id}/machines/${machineId}/accounts/opencode/active`,
      {
        method: 'PUT',
        headers: ownerHeaders(),
        body: JSON.stringify({ accountId: 'acct-3' }),
      },
    );
    expect(manualRes.status).toBe(200);
    sentFrames.length = 0;

    // Turn ends: automatic switch must abort and leave owner's acct-3 active!
    const stRes = await reportStatus(s, token, sessionId, 1, 'failed', 'ses_abort_1');
    expect(stRes.status).toBe(200);
    const stBody = (await stRes.json()) as {
      session: { status: string; runEpoch: number };
    };
    expect(stBody.session.status).toBe('rate_limited');
    expect(stBody.session.runEpoch).toBe(1);
    expect(sentFrames.some((f) => f.type === 'machine.account.set_active')).toBe(false);

    const machineRow = s.db
      .select({ capabilities: machineTable.capabilities })
      .from(machineTable)
      .where(eq(machineTable.id, machineId))
      .get();
    expect(machineRow?.capabilities?.accounts?.opencode?.activeAccountId).toBe('acct-3');

    const recordsRes = await s.app.request(
      `/api/oar/sessions/${sessionId}/records?viewKind=worker&limit=50`,
      { headers: ownerHeaders() },
    );
    const recordsBody = (await recordsRes.json()) as {
      records: Array<{ kind: string; payload: Record<string, unknown> }>;
    };
    const abortRec = recordsBody.records.find(
      (r) => r.kind === 'lifecycle' && r.payload?.event === 'account_switch',
    );
    expect(abortRec?.payload).toMatchObject({
      event: 'account_switch',
      state: 'aborted',
      vendor: 'opencode',
      fromAccountId: 'acct-1',
      automatic: true,
      reason: 'owner-changed-selection',
    });
  });

  test('refuses automatic switch when session uses a non-subscription API key credential', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });

    // Grant a static OPENCODE_API_KEY env secret to worker sessions
    const apiKeySecret = createSecret(
      { db: s.db, box: s.ctx.secretBox },
      {
        teamId: s.team.id,
        name: 'OPENCODE_API_KEY',
        value: 'sk-static-opencode-key-123456',
        kind: 'env',
      },
    );
    const wpRes = await s.app.request(`/api/teams/${s.team.id}/work-policies/session`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ secrets: [apiKeySecret.id] }),
    });
    expect(wpRes.status).toBe(200);

    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: 6,
          accounts: {
            opencode: {
              activeAccountId: 'acct-1',
              accounts: [
                { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const sentFrames: Array<Record<string, unknown>> = [];
    const rel = s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      sentFrames.push(frame as unknown as Record<string, unknown>);
    });
    disposables.push(rel);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'opencode',
        prompt: 'Metered static key run',
        cwd: '/tmp/s125-nonsub',
        clientMessageId: 's125-nonsub-1',
      }),
    });
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };
    sentFrames.length = 0;

    await reportStatus(s, token, sessionId, 1, 'active', 'ses_nonsub_1');
    await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'error',
        payload: { failure: 'quota', status: 429, reason: '429 usage limit reached' },
      },
    ]);
    const stRes = await reportStatus(s, token, sessionId, 1, 'failed', 'ses_nonsub_1');
    expect(stRes.status).toBe(200);
    const stBody = (await stRes.json()) as {
      session: { status: string; runEpoch: number };
    };
    expect(stBody.session.status).toBe('rate_limited');
    expect(stBody.session.runEpoch).toBe(1);
    expect(sentFrames.some((f) => f.type === 'machine.account.set_active')).toBe(false);

    const recordsRes = await s.app.request(
      `/api/oar/sessions/${sessionId}/records?viewKind=worker&limit=50`,
      { headers: ownerHeaders() },
    );
    const recordsBody = (await recordsRes.json()) as {
      records: Array<{ kind: string; payload: Record<string, unknown> }>;
    };
    const blockedRec = recordsBody.records.find(
      (r) => r.kind === 'lifecycle' && r.payload?.event === 'account_switch',
    );
    expect(blockedRec?.payload).toMatchObject({
      event: 'account_switch',
      state: 'blocked',
      vendor: 'opencode',
      fromAccountId: 'acct-1',
      automatic: true,
      reason: 'non-subscription',
    });
  });

  test('refuses automatic switch when session conversation history cannot move to another account', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    await s.app.request(`/api/teams/${s.team.id}`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ automaticAccountSwitching: true }),
    });

    const machineId = insertMachine(s, { name: 'tw-dev' });
    const token = machineToken(s, machineId);
    const allUnsupported = {
      open: 'supported' as const,
      prompt: 'supported' as const,
      stream: 'supported' as const,
      abort: 'supported' as const,
      dispose: 'supported' as const,
      resume: 'unsupported' as const,
      appendSystemPrompt: 'supported' as const,
      replaceSystemPrompt: 'unsupported' as const,
      stdioHostTools: 'supported' as const,
      httpHostToolsWithCredentials: 'unsupported' as const,
      installation: 'supported' as const,
      login: 'supported' as const,
      accountUsage: 'supported' as const,
      upgrade: 'unsupported' as const,
    };
    s.db
      .update(machineTable)
      .set({
        claudeCodeReport: { installed: true, hostname: 'tw-dev', models: [] },
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: 6,
          harnesses: [
            {
              runtime: 'claude',
              version: '1.0.0',
              probedAt: Date.now(),
              operations: allUnsupported,
            },
          ],
          accounts: {
            claude: {
              activeAccountId: 'acct-1',
              accounts: [
                { id: 'acct-1', label: 'Claude 1', state: 'signed-in', paused: false },
                { id: 'acct-2', label: 'Claude 2', state: 'signed-in', paused: false },
              ],
            },
          },
        },
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const sentFrames: Array<Record<string, unknown>> = [];
    const rel = s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
      sentFrames.push(frame as unknown as Record<string, unknown>);
    });
    disposables.push(rel);

    const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({
        machineId,
        runtime: 'claude',
        prompt: 'Multi-step refactor',
        cwd: '/tmp/s125-unmovable',
        clientMessageId: 's125-unmovable-1',
      }),
    });
    const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
      workerSessionId: string;
    };
    sentFrames.length = 0;

    await reportStatus(s, token, sessionId, 1, 'active', 'ses_claude_unmovable');
    await appendRecords(s, token, sessionId, 1, [
      {
        oarSeq: 0,
        at: Date.now(),
        kind: 'assistant',
        payload: { text: 'Step 1 completed.' },
      },
      {
        oarSeq: 1,
        at: Date.now(),
        kind: 'error',
        payload: { failure: 'quota', status: 429, reason: 'Claude usage limit reached' },
      },
    ]);
    const stRes = await reportStatus(s, token, sessionId, 1, 'failed', 'ses_claude_unmovable');
    expect(stRes.status).toBe(200);
    const stBody = (await stRes.json()) as {
      session: { status: string; runEpoch: number };
    };
    expect(stBody.session.status).toBe('rate_limited');
    expect(stBody.session.runEpoch).toBe(1);
    expect(sentFrames.some((f) => f.type === 'machine.account.set_active')).toBe(false);

    const recordsRes = await s.app.request(
      `/api/oar/sessions/${sessionId}/records?viewKind=worker&limit=50`,
      { headers: ownerHeaders() },
    );
    const recordsBody = (await recordsRes.json()) as {
      records: Array<{ kind: string; payload: Record<string, unknown> }>;
    };
    const blockedRec = recordsBody.records.find(
      (r) => r.kind === 'lifecycle' && r.payload?.event === 'account_switch',
    );
    expect(blockedRec?.payload).toMatchObject({
      event: 'account_switch',
      state: 'blocked',
      vendor: 'claude',
      fromAccountId: 'acct-1',
      automatic: true,
      reason: 'history-cannot-move',
    });
  });

  test('isRunnerVendorAccountSwitchDestination enforces quota windows and limitedUntil timestamps', () => {
    const now = 1_700_000_000_000;
    expect(
      isRunnerVendorAccountSwitchDestination(
        {
          id: 'acct-ok',
          label: 'OK',
          state: 'signed-in',
          paused: false,
          usage: {
            updatedAt: now,
            windows: [
              { name: '5h', usedPercent: 80 },
              { name: '7d', usedPercent: 100, resetsAt: new Date(now - 1000).toISOString() },
            ],
          },
        },
        now,
        { vendor: 'claude' },
      ),
    ).toBe(true);

    expect(
      isRunnerVendorAccountSwitchDestination(
        {
          id: 'acct-no-reset',
          label: 'Exhausted no reset',
          state: 'signed-in',
          paused: false,
          usage: { updatedAt: now, windows: [{ name: '5h', usedPercent: 100 }] },
        },
        now,
        { vendor: 'claude' },
      ),
    ).toBe(false);

    expect(
      isRunnerVendorAccountSwitchDestination(
        {
          id: 'acct-limited',
          label: 'Limited',
          state: 'signed-in',
          paused: false,
          limitedUntil: now + 60_000,
        },
        now,
        { vendor: 'claude' },
      ),
    ).toBe(false);
  });

  test('resolveNextRunnerVendorAccount wraps from middle account in configured order', () => {
    const now = 1_700_000_000_000;
    const picked = resolveNextRunnerVendorAccount(
      {
        activeAccountId: 'acct-2',
        accounts: [
          { id: 'acct-1', label: 'A1', state: 'signed-in', paused: false },
          { id: 'acct-2', label: 'A2', state: 'signed-in', paused: false },
          { id: 'acct-3', label: 'A3', state: 'signed-in', paused: false },
        ],
      },
      'acct-2',
      now,
      { vendor: 'claude' },
    );
    expect(picked?.id).toBe('acct-3');

    const wrapped = resolveNextRunnerVendorAccount(
      {
        activeAccountId: 'acct-2',
        accounts: [
          { id: 'acct-1', label: 'A1', state: 'signed-in', paused: false },
          { id: 'acct-2', label: 'A2', state: 'signed-in', paused: false },
          { id: 'acct-3', label: 'A3', state: 'signed-in', paused: true },
        ],
      },
      'acct-2',
      now,
      { vendor: 'claude' },
    );
    expect(wrapped?.id).toBe('acct-1');

    const firstNext = resolveNextRunnerVendorAccount(
      {
        activeAccountId: 'acct-1',
        accounts: [
          { id: 'acct-1', label: 'A1', state: 'signed-in', paused: false },
          { id: 'acct-2', label: 'A2', state: 'signed-in', paused: false },
          { id: 'acct-3', label: 'A3', state: 'signed-in', paused: false },
        ],
      },
      'acct-1',
      now,
      { vendor: 'claude' },
    );
    expect(firstNext?.id).toBe('acct-2');
  });

  test('evaluateSessionAccountSwitchEligibility respects meta.projectId secrets and fromAccountId plan', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    const projRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: ownerHeaders(),
      body: JSON.stringify({ name: 's125-elig', repoUrl: 'https://example.com/org/repo.git' }),
    });
    expect(projRes.status).toBe(201);
    const { id: projectId } = (await projRes.json()) as { id: string };
    const secret = createSecret(
      { db: s.db, box: s.ctx.secretBox },
      {
        teamId: s.team.id,
        projectId,
        name: 'OPENAI_API_KEY',
        value: 'sk-proj-override',
        kind: 'env',
      },
    );
    const wpRes = await s.app.request(`/api/teams/${s.team.id}/work-policies/session`, {
      method: 'PATCH',
      headers: ownerHeaders(),
      body: JSON.stringify({ secrets: [secret.id] }),
    });
    expect(wpRes.status).toBe(200);
    const now = Date.now();

    const row = {
      id: 'sess-s125-elig',
      teamId: s.team.id,
      machineId: 'mach-1',
      kind: 'worker' as const,
      runtime: 'codex' as const,
      status: 'failed' as const,
      runEpoch: 1,
      runtimeSessionId: 'rt-1',
      createdAt: now,
      updatedAt: now,
    } as typeof sessionTable.$inferSelect;

    expect(
      evaluateSessionAccountSwitchEligibility(s.ctx, {
        row,
        vendor: 'codex',
        fromAccountId: 'acct-1',
        capabilities: null,
        meta: { projectId },
        records: [],
      }),
    ).toEqual({ ok: false, reason: 'non-subscription' });

    expect(
      evaluateSessionAccountSwitchEligibility(s.ctx, {
        row,
        vendor: 'codex',
        fromAccountId: 'acct-2',
        capabilities: {
          mcpServers: [],
          skills: [],
          runnerProtocolVersion: 6,
          accounts: {
            codex: {
              activeAccountId: 'acct-2',
              accounts: [
                { id: 'acct-1', label: 'Sub', state: 'signed-in', paused: false, plan: 'plus' },
                { id: 'acct-2', label: 'API', state: 'signed-in', paused: false, plan: 'api-key' },
              ],
            },
          },
        },
        meta: null,
        records: [],
      }),
    ).toEqual({ ok: false, reason: 'non-subscription' });
  });

  for (const mode of ['set_active', 'delete'] as const) {
    test(`aborts automatic switch while manual ${mode} awaits runner confirmation (#5835)`, async () => {
      const s = bootServer({ authToken: OWNER_TOKEN });
      disposables.push(() => s.dispose());
      await s.app.request(`/api/teams/${s.team.id}`, {
        method: 'PATCH',
        headers: ownerHeaders(),
        body: JSON.stringify({ automaticAccountSwitching: true }),
      });
      const machineId = insertMachine(s, { name: `tw-dev-inflight-${mode}` });
      const token = machineToken(s, machineId);
      s.db
        .update(machineTable)
        .set({
          capabilities: {
            mcpServers: [],
            skills: [],
            runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
            accounts: {
              opencode: {
                activeAccountId: 'acct-1',
                accounts: [
                  { id: 'acct-1', label: 'OpenCode 1', state: 'signed-in', paused: false },
                  { id: 'acct-2', label: 'OpenCode 2', state: 'signed-in', paused: false },
                  { id: 'acct-3', label: 'OpenCode 3', state: 'signed-in', paused: false },
                ],
              },
            },
          },
        })
        .where(eq(machineTable.id, machineId))
        .run();

      let manualRequestId: string | null = null;
      const sentFrames: Array<Record<string, unknown>> = [];
      const targetType = `machine.account.${mode}`;
      const release = s.machineHub.subscribeMachine(s.team.id, machineId, (frame) => {
        const rec = frame as unknown as Record<string, unknown>;
        sentFrames.push(rec);
        if (typeof rec.requestId !== 'string' || typeof rec.type !== 'string') return;
        if (!rec.type.startsWith('machine.account.')) return;
        if (rec.type === targetType && rec.accountId === 'acct-3' && manualRequestId === null) {
          manualRequestId = rec.requestId;
          return;
        }
        const rid = rec.requestId;
        queueMicrotask(() => {
          acceptRunnerAccountChange(s.machineHub, machineId, rid, {
            connectionId: s.machineHub.connectionId(machineId) ?? '',
            result: { status: 'done' },
          });
        });
      });
      disposables.push(release);

      const dispatchRes = await s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: ownerHeaders(),
        body: JSON.stringify({
          machineId,
          runtime: 'opencode',
          prompt: `Task racing with in-flight ${mode}`,
          cwd: `/tmp/s125-inflight-${mode}`,
          clientMessageId: `s125-inflight-${mode}-1`,
        }),
      });
      const { workerSessionId: sessionId } = (await dispatchRes.json()) as {
        workerSessionId: string;
      };
      await reportStatus(s, token, sessionId, 1, 'active', `ses_inflight_${mode}`);
      await appendRecords(s, token, sessionId, 1, [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'error',
          payload: { failure: 'quota', status: 429, reason: '429 usage limit reached' },
        },
      ]);

      const manualPromise =
        mode === 'set_active'
          ? s.app.request(
              `/api/teams/${s.team.id}/machines/${machineId}/accounts/opencode/active`,
              {
                method: 'PUT',
                headers: ownerHeaders(),
                body: JSON.stringify({ accountId: 'acct-3' }),
              },
            )
          : s.app.request(
              `/api/teams/${s.team.id}/machines/${machineId}/accounts/opencode/acct-3`,
              {
                method: 'DELETE',
                headers: ownerHeaders(),
              },
            );
      await new Promise((r) => setTimeout(r, 20));
      expect(manualRequestId).not.toBeNull();

      const stRes = await reportStatus(s, token, sessionId, 1, 'failed', `ses_inflight_${mode}`);
      expect(stRes.status).toBe(200);
      const stBody = (await stRes.json()) as { session: { status: string; runEpoch: number } };
      expect(stBody.session.status).toBe('rate_limited');
      expect(stBody.session.runEpoch).toBe(1);
      expect(
        sentFrames.filter(
          (f) => f.type === 'machine.account.set_active' && f.accountId === 'acct-2',
        ),
      ).toHaveLength(0);

      acceptRunnerAccountChange(s.machineHub, machineId, manualRequestId!, {
        connectionId: s.machineHub.connectionId(machineId) ?? '',
        result: { status: 'done' },
      });
      expect((await manualPromise).status).toBe(200);
    });
  }
});
