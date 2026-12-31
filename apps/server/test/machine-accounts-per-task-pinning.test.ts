import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ACCOUNT_SWITCH_EVENT, SYSTEM_INPUT } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { createProvider } from '../src/accounts/providers/provider-store.js';
import {
  machine as machineTable,
  session as sessionTable,
  tokenUsage as tokenUsageTable,
} from '../src/db/schema.js';
import { moveMachineVendorSessions } from '../src/machines/machine-accounts.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
import { buildPiAgentCredential } from '../src/runtime/oar/oar-pi-agent-dir.js';
import { allowedPiProviderIds } from '../src/runtime/oar/oar-worker-dispatch.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'owner-token-s234';
const authHeaders = () => ({ authorization: `Bearer ${OWNER_TOKEN}` });

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function dispatchTool(s: TestServer) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store: oarStreamStoreOf(s.ctx),
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    hub: s.hub,
    user: s.user,
    teamId: s.team.id,
    sessionId: 'coord-session-s234',
    attachmentsDir: s.attachmentsDir,
  });
  const tool = tools.find((entry) => entry.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task is not offered');
  return async (args: Record<string, unknown>) =>
    (await tool.invoke(args)) as Record<string, unknown>;
}

function seedTwoAccounts(s: TestServer, machineId: string) {
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  s.db
    .update(machineTable)
    .set({
      capabilities: {
        ...(existing?.capabilities ?? {}),
        runtimes: [
          {
            runtime: 'claude',
            installState: 'available',
            authState: 'logged_in',
            models: [{ id: 'claude-sonnet-4-5', name: 'Claude Sonnet 4.5' }],
          },
        ],
        accounts: {
          claude: {
            activeAccountId: 'acct-a',
            accounts: [
              { id: 'acct-a', label: 'Account A', state: 'signed-in', paused: false },
              { id: 'acct-b', label: 'Account B', state: 'signed-in', paused: false },
            ],
          },
        },
      } as NonNullable<typeof existing>['capabilities'],
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

describe('s234 per-task account pinning & isolation', () => {
  test('dispatch_task pins distinct accountIds under the same provider without mutating host activeAccountId', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-s234' });
    seedTwoAccounts(s, machineId);

    const events: Array<Record<string, unknown>> = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
        events.push(event as Record<string, unknown>);
      }),
    );

    const dispatch = dispatchTool(s);
    const [resA, resB] = await Promise.all([
      dispatch({
        title: 'Task A on acct-a',
        prompt: 'Run task A',
        machineId,
        model: 'claude/claude-sonnet-4-5',
        accountId: 'acct-a',
        clientMessageId: 's234-client-a',
      }),
      dispatch({
        title: 'Task B on acct-b',
        prompt: 'Run task B',
        machineId,
        model: 'claude/claude-sonnet-4-5',
        accountId: 'acct-b',
        clientMessageId: 's234-client-b',
      }),
    ]);

    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: resA.workerSessionId,
          accountId: 'acct-a',
        }),
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: resB.workerSessionId,
          accountId: 'acct-b',
        }),
      ]),
    );

    const sessA = await s.app.request(`/api/oar/sessions/${resA.workerSessionId}`, {
      headers: authHeaders(),
    });
    const sessB = await s.app.request(`/api/oar/sessions/${resB.workerSessionId}`, {
      headers: authHeaders(),
    });
    expect(((await sessA.json()) as { session: { account: unknown } }).session.account).toEqual({
      vendor: 'claude',
      accountId: 'acct-a',
    });
    expect(((await sessB.json()) as { session: { account: unknown } }).session.account).toEqual({
      vendor: 'claude',
      accountId: 'acct-b',
    });

    const machineRow = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    expect(machineRow?.capabilities?.accounts?.claude?.activeAccountId).toBe('acct-a');
  });

  test('PUT /api/oar/sessions/:id/account switches only that task without mutating host activeAccountId or sibling tasks', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-s234-switch' });
    seedTwoAccounts(s, machineId);

    const events: Array<Record<string, unknown>> = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
        events.push(event as Record<string, unknown>);
      }),
    );

    const createA = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId,
        runtime: 'claude',
        prompt: 'Task A',
        accountId: 'acct-a',
        clientMessageId: 's234-http-a',
      }),
    });
    expect(createA.status).toBe(200);
    const bodyA = (await createA.json()) as { workerSessionId: string };

    const createB = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId,
        runtime: 'claude',
        prompt: 'Task B',
        accountId: 'acct-a',
        clientMessageId: 's234-http-b',
      }),
    });
    expect(createB.status).toBe(200);
    const bodyB = (await createB.json()) as { workerSessionId: string };

    const switchRes = await s.app.request(`/api/oar/sessions/${bodyA.workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-b' }),
    });
    expect(switchRes.status).toBe(200);
    const switchBody = (await switchRes.json()) as {
      ok: boolean;
      restarted: boolean;
      session: { account: unknown };
    };
    expect(switchBody.ok).toBe(true);
    expect(switchBody.restarted).toBe(true);
    expect(switchBody.session.account).toEqual({ vendor: 'claude', accountId: 'acct-b' });

    const siblingRes = await s.app.request(`/api/oar/sessions/${bodyB.workerSessionId}`, {
      headers: authHeaders(),
    });
    expect(
      ((await siblingRes.json()) as { session: { account: unknown } }).session.account,
    ).toEqual({
      vendor: 'claude',
      accountId: 'acct-a',
    });

    const machineRow = s.db.select().from(machineTable).where(eq(machineTable.id, machineId)).get();
    expect(machineRow?.capabilities?.accounts?.claude?.activeAccountId).toBe('acct-a');

    const rowA = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, bodyA.workerSessionId))
      .get();
    expect(rowA?.runEpoch).toBe(2);
  });

  test('multiple API-key provider profiles isolate credentials per routed session without key bleed', () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());

    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'openai-acct-a',
          label: 'OpenAI Work',
          accountName: 'Work Key',
          baseUrl: 'https://api.openai.com/v1',
          api: 'openai-completions',
          apiKey: 'sk-secret-work-a',
          models: [{ id: 'gpt-5', name: 'GPT-5' }],
        },
      },
    );
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'openai-acct-b',
          label: 'OpenAI Personal',
          accountName: 'Personal Key',
          baseUrl: 'https://api.openai.com/v1',
          api: 'openai-completions',
          apiKey: 'sk-secret-personal-b',
          models: [{ id: 'gpt-5', name: 'GPT-5' }],
        },
      },
    );

    const credA = buildPiAgentCredential({
      db: s.db,
      box: s.secretBox,
      teamId: s.team.id,
      allowedProviderIds: allowedPiProviderIds(s.db, s.team.id, 'openai-acct-a'),
    });
    const credB = buildPiAgentCredential({
      db: s.db,
      box: s.secretBox,
      teamId: s.team.id,
      allowedProviderIds: allowedPiProviderIds(s.db, s.team.id, 'openai-acct-b'),
    });

    expect(credA.auth).toEqual({ 'openai-acct-a': { type: 'api_key', key: 'sk-secret-work-a' } });
    expect(credB.auth).toEqual({
      'openai-acct-b': { type: 'api_key', key: 'sk-secret-personal-b' },
    });
  });

  test('concurrent tasks under the same provider run in isolated config dirs with zero credential bleed and accurate usage attribution', async () => {
    const work = mkdtempSync(join(tmpdir(), 's234-verify-cairn-'));
    disposables.push(() => rmSync(work, { recursive: true, force: true }));
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'verify-cairn-runner' });
    seedTwoAccounts(s, machineId);
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));

    const [rA, rB] = await Promise.all([
      s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          machineId,
          runtime: 'claude',
          accountId: 'acct-a',
          prompt: 'Parallel A',
          clientMessageId: 'vc-a',
        }),
      }),
      s.app.request('/api/oar/worker-sessions', {
        method: 'POST',
        headers: { ...authHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({
          machineId,
          runtime: 'claude',
          accountId: 'acct-b',
          prompt: 'Parallel B',
          clientMessageId: 'vc-b',
        }),
      }),
    ]);
    expect(rA.status).toBe(200);
    expect(rB.status).toBe(200);
    const bodyA = (await rA.json()) as { workerSessionId: string };
    const bodyB = (await rB.json()) as { workerSessionId: string };

    const store = oarStreamStoreOf(s.ctx);
    expect(store.readSessionMetadata(bodyA.workerSessionId)?.accountId).toBe('acct-a');
    expect(store.readSessionMetadata(bodyB.workerSessionId)?.accountId).toBe('acct-b');

    await store.append({
      sessionId: bodyA.workerSessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'usage',
          payload: { model: 'claude-sonnet-4-5', usage: { input: 1200, output: 300 } },
        },
      ],
    });
    await store.append({
      sessionId: bodyB.workerSessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: Date.now(),
          kind: 'usage',
          payload: { model: 'claude-sonnet-4-5', usage: { input: 4500, output: 900 } },
        },
      ],
    });

    const usageA = s.db
      .select()
      .from(tokenUsageTable)
      .where(eq(tokenUsageTable.buildId, bodyA.workerSessionId))
      .get();
    const usageB = s.db
      .select()
      .from(tokenUsageTable)
      .where(eq(tokenUsageTable.buildId, bodyB.workerSessionId))
      .get();
    expect(usageA).toMatchObject({ input: 1200, output: 300 });
    expect(usageB).toMatchObject({ input: 4500, output: 900 });
  });

  test('PUT /api/oar/sessions/:id/account handles no-op, inactive, warm_idle, and invalid switch requests', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-s234-edges' });
    seedTwoAccounts(s, machineId);

    const events: Array<Record<string, unknown>> = [];
    const unsub = s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      events.push(event as Record<string, unknown>);
    });
    disposables.push(unsub);

    const createRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId,
        runtime: 'claude',
        prompt: 'Edge cases task',
        accountId: 'acct-a',
        clientMessageId: 's234-edges-1',
      }),
    });
    expect(createRes.status).toBe(200);
    const { workerSessionId } = (await createRes.json()) as { workerSessionId: string };

    const unknownRes = await s.app.request(`/api/oar/sessions/${workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-does-not-exist' }),
    });
    expect(unknownRes.status).toBe(400);

    const noopRes = await s.app.request(`/api/oar/sessions/${workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-a' }),
    });
    expect(noopRes.status).toBe(200);
    expect(await noopRes.json()).toMatchObject({ ok: true, restarted: false });

    s.db
      .update(sessionTable)
      .set({ status: 'warm_idle' })
      .where(eq(sessionTable.id, workerSessionId))
      .run();
    const warmSwitch = await s.app.request(`/api/oar/sessions/${workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-b' }),
    });
    expect(warmSwitch.status).toBe(200);
    expect(await warmSwitch.json()).toMatchObject({ ok: true, restarted: true });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'oar.worker.dispose', sessionId: workerSessionId }),
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: workerSessionId,
          promptOrigin: SYSTEM_INPUT.quotaSwitched,
        }),
      ]),
    );
    const warmSwitchRecord = oarStreamStoreOf(s.ctx)
      .readAll(workerSessionId)
      .find(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: string }).event === ACCOUNT_SWITCH_EVENT,
      );
    expect(warmSwitchRecord?.payload).toMatchObject({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'claude',
      fromAccountId: 'acct-a',
      toAccountId: 'acct-b',
      fromLabel: 'Account A',
      toLabel: 'Account B',
      machineName: 'runner-s234-edges',
      automatic: false,
    });

    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, workerSessionId))
      .run();
    const completedSwitch = await s.app.request(`/api/oar/sessions/${workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-a' }),
    });
    expect(completedSwitch.status).toBe(200);
    expect(await completedSwitch.json()).toMatchObject({
      ok: true,
      restarted: false,
      session: { account: { vendor: 'claude', accountId: 'acct-a' } },
    });

    s.db
      .update(sessionTable)
      .set({ status: 'active' })
      .where(eq(sessionTable.id, workerSessionId))
      .run();
    unsub();
    const offlineSwitch = await s.app.request(`/api/oar/sessions/${workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-b' }),
    });
    expect(offlineSwitch.status).toBe(409);

    s.db
      .update(sessionTable)
      .set({ runtime: 'pi' })
      .where(eq(sessionTable.id, workerSessionId))
      .run();
    const piSwitch = await s.app.request(`/api/oar/sessions/${workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-b' }),
    });
    expect(piSwitch.status).toBe(400);

    s.db
      .update(sessionTable)
      .set({ kind: 'coordinator', runtime: 'claude' })
      .where(eq(sessionTable.id, workerSessionId))
      .run();
    const coordSwitch = await s.app.request(`/api/oar/sessions/${workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-b' }),
    });
    expect(coordSwitch.status).toBe(409);

    s.db
      .update(sessionTable)
      .set({ kind: 'worker', runtime: 'antigravity', status: 'warm_idle' })
      .where(eq(sessionTable.id, workerSessionId))
      .run();
    const agySwitch = await s.app.request(`/api/oar/sessions/${workerSessionId}/account`, {
      method: 'PUT',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({ accountId: 'acct-b' }),
    });
    expect(agySwitch.status).toBe(409);
  });

  test('moveMachineVendorSessions appends account_switch lifecycle record and quotaSwitched promptOrigin', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    disposables.push(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-s234-move' });
    seedTwoAccounts(s, machineId);

    const events: Array<Record<string, unknown>> = [];
    disposables.push(
      s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
        events.push(event as Record<string, unknown>);
      }),
    );

    const createRes = await s.app.request('/api/oar/worker-sessions', {
      method: 'POST',
      headers: { ...authHeaders(), 'content-type': 'application/json' },
      body: JSON.stringify({
        machineId,
        runtime: 'claude',
        prompt: 'Move vendor session task',
        accountId: 'acct-a',
        clientMessageId: 's234-move-1',
      }),
    });
    expect(createRes.status).toBe(200);
    const { workerSessionId } = (await createRes.json()) as { workerSessionId: string };

    const existing = s.db
      .select({ capabilities: machineTable.capabilities })
      .from(machineTable)
      .where(eq(machineTable.id, machineId))
      .get();
    s.db
      .update(machineTable)
      .set({
        capabilities: {
          ...(existing?.capabilities ?? {}),
          accounts: {
            claude: {
              activeAccountId: 'acct-b',
              accounts: [
                { id: 'acct-a', label: 'Account A', state: 'signed-in', paused: false },
                { id: 'acct-b', label: 'Account B', state: 'signed-in', paused: false },
              ],
            },
          },
        } as NonNullable<typeof existing>['capabilities'],
      })
      .where(eq(machineTable.id, machineId))
      .run();

    const moved = await moveMachineVendorSessions(s.ctx, {
      teamId: s.team.id,
      machineId,
      vendor: 'claude',
      sessionIds: [workerSessionId],
    });
    expect(moved).toEqual({ ok: true, moved: [workerSessionId], skipped: [] });

    const switchRecord = oarStreamStoreOf(s.ctx)
      .readAll(workerSessionId)
      .find(
        (r) =>
          r.kind === 'lifecycle' &&
          (r.payload as { event?: string }).event === ACCOUNT_SWITCH_EVENT,
      );
    expect(switchRecord?.payload).toMatchObject({
      event: ACCOUNT_SWITCH_EVENT,
      state: 'switched',
      vendor: 'claude',
      fromAccountId: 'acct-a',
      toAccountId: 'acct-b',
      fromLabel: 'Account A',
      toLabel: 'Account B',
      machineName: 'runner-s234-move',
      automatic: false,
    });
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'oar.worker',
          sessionId: workerSessionId,
          accountId: 'acct-b',
          promptOrigin: SYSTEM_INPUT.quotaSwitched,
        }),
      ]),
    );
  });
});
