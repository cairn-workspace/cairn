import { join } from 'node:path';
import { type MachineCapabilities, newChiefThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  machine,
  project,
  provider,
  session as sessionTable,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

describe('PUT /api/teams/:id/chief/threads/:tid/model supervisor switching', () => {
  test('forwards resolved runtime and model to supervisor on native, pi, and default reset switches', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const now = Date.now();
    const machineId = insertMachine(s, { name: 'chief-model-runner' });
    const capabilities: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      runtimes: [
        {
          runtime: 'codebuddy',
          installState: 'available',
          installable: true,
          authState: 'logged_in',
          models: [{ id: 'hy4flash-free', name: 'HY4 Flash Free' }],
          probedAt: now,
        },
      ],
      accounts: {
        codebuddy: {
          activeAccountId: 'acct-cb',
          accounts: [{ id: 'acct-cb', label: 'CodeBuddy', state: 'signed-in', paused: false }],
        },
      },
    };
    s.db
      .update(machine)
      .set({ online: true, lastSeenAt: now, capabilities })
      .where(eq(machine.id, machineId))
      .run();
    s.db
      .insert(provider)
      .values({
        id: 'prov-relay-acp',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'relay-acp',
        label: 'Relay ACP',
        baseUrl: 'https://relay-acp.example.test/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'gpt-custom', name: 'GPT Custom' }],
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const chiefRow = ensureChief(s.svc, s.team.id);
    const threadId = 'thread-chief-model-switch';
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Switch test',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-1',
        sessionOpenedAt: now,
        activeRun: null,
      })
      .run();

    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      streamsDir: join(s.homeDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      dataDir: s.dataDir,
      machineHub: s.machineHub,
    });
    vi.spyOn(supervisor, 'hasSession').mockImplementation((tid) => tid === threadId);
    const switchModelOrEffort = vi
      .spyOn(supervisor, 'switchModelOrEffort')
      .mockResolvedValue({ ok: true, mode: 'cold_reopen' });
    s.ctx.oarCoordinatorSupervisor = supervisor;

    const nativeRes = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model`,
      {
        model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: 'high' },
      },
    );
    expect(nativeRes.status).toBe(200);
    expect(await nativeRes.json()).toMatchObject({ switchMode: 'cold_reopen' });
    expect(switchModelOrEffort).toHaveBeenCalledWith(threadId, {
      runtime: 'codebuddy',
      model: 'hy4flash-free',
      effort: 'high',
    });

    switchModelOrEffort.mockClear();

    const piRes = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model`,
      {
        model: { provider: 'relay-acp', modelId: 'gpt-custom', thinkingLevel: null },
      },
    );
    expect(piRes.status).toBe(200);
    expect(await piRes.json()).toMatchObject({ switchMode: 'cold_reopen' });
    expect(switchModelOrEffort).toHaveBeenCalledWith(threadId, {
      runtime: 'pi',
      model: 'relay-acp/gpt-custom',
    });

    switchModelOrEffort.mockClear();

    const resetRes = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model`,
      { model: null },
    );
    expect(resetRes.status).toBe(200);
    expect(switchModelOrEffort).toHaveBeenCalledWith(threadId, {
      runtime: 'pi',
      model: 'relay-acp/gpt-custom',
    });
  });
});

describe('routes-chief OAR worker question answer and cancel flows', () => {
  const OWNER_TOKEN = 'owner-token-routes-chief-questions';

  function authHeaders(token: string) {
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  }

  function setupWorker(s: TestServer, suffix: string) {
    const machineId = insertMachine(s, { name: `runner-chief-${suffix}` });
    const mToken = `machine-token-${machineId}`;
    s.db
      .update(machine)
      .set({ tokenHash: sha256Hex(mToken) })
      .where(eq(machine.id, machineId))
      .run();
    const projectId = newUuidv7();
    s.db
      .insert(project)
      .values({ id: projectId, name: `proj-chief-${suffix}`, teamId: s.team.id })
      .run();
    const chiefRow = ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id);
    const threadId = newChiefThreadId(newUuidv7());
    const now = nowMs();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        projectId,
        title: `Thread ${suffix}`,
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: now,
        toolDefHashes: {},
        toolResultHashes: {},
      })
      .run();
    const sessionId = newRecordId();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        parentChiefThreadId: threadId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const todoId = newRecordId();
    s.db
      .insert(todo)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: `chief-task-${suffix}`,
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: sessionId,
      })
      .run();
    return { machineId, mToken, threadId, sessionId };
  }

  async function waitForCard(s: TestServer, requestId: string) {
    for (let i = 0; i < 40; i += 1) {
      const row = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
      if (row) return row;
      await new Promise((r) => setTimeout(r, 25));
    }
    return undefined;
  }

  test('answering an active blocking worker question resolves it without dispatching a parked follow-up', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    const { machineId, mToken, threadId, sessionId } = setupWorker(s, 'active-answer');
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev: unknown) =>
      events.push(ev as Record<string, unknown>),
    );

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-blocking-answer',
        questions: [{ header: 'Choice', question: 'Pick one?', options: [{ label: 'Alpha' }] }],
      }),
    });
    expect(await waitForCard(s, 'req-blocking-answer')).toBeTruthy();

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-blocking-answer/answer`,
      {
        method: 'POST',
        headers: authHeaders(OWNER_TOKEN),
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['Alpha'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);
    const toolRes = await pending;
    expect(toolRes.status).toBe(200);
    expect((await toolRes.json()) as { answer?: string }).toMatchObject({
      requestId: 'req-blocking-answer',
      answer: expect.stringContaining('Alpha'),
    });
    expect(events.filter((e) => e.type === 'oar.worker')).toHaveLength(0);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('active');
  });

  test('cancelling an active blocking worker question resolves cancelled without dispatching a parked follow-up', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    const { machineId, mToken, threadId, sessionId } = setupWorker(s, 'active-cancel');
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev: unknown) =>
      events.push(ev as Record<string, unknown>),
    );

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-blocking-cancel',
        questions: [{ header: 'Choice', question: 'Pick one?', options: [{ label: 'Alpha' }] }],
      }),
    });
    expect(await waitForCard(s, 'req-blocking-cancel')).toBeTruthy();

    const cancelRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-blocking-cancel/cancel`,
      { method: 'POST', headers: { authorization: `Bearer ${OWNER_TOKEN}` } },
    );
    expect(cancelRes.status).toBe(200);
    const toolRes = await pending;
    expect(toolRes.status).toBe(200);
    expect(await toolRes.json()).toEqual({
      requestId: 'req-blocking-cancel',
      cancelled: true,
    });
    expect(events.filter((e) => e.type === 'oar.worker')).toHaveLength(0);
  });

  test('cancelling a parked worker question after completion dispatches a follow-up turn', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    s.ctx.oarQuestionParkMs = 60;
    const { machineId, mToken, threadId, sessionId } = setupWorker(s, 'parked-cancel');

    const parkedRes = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-parked-cancel',
        questions: [{ header: 'Choice', question: 'Pick one?', options: [{ label: 'Beta' }] }],
      }),
    });
    expect(parkedRes.status).toBe(200);
    expect(((await parkedRes.json()) as { parked?: boolean }).parked).toBe(true);

    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });

    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev: unknown) =>
      events.push(ev as Record<string, unknown>),
    );

    const cancelRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-parked-cancel/cancel`,
      { method: 'POST', headers: { authorization: `Bearer ${OWNER_TOKEN}` } },
    );
    expect(cancelRes.status).toBe(200);
    const card = askQuestionContentOf(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'req-parked-cancel')).get()
        ?.content,
    );
    expect(card?.status).toBe('cancelled');
    const dispatched = events.filter((e) => e.type === 'oar.worker');
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.runEpoch).toBe(2);
    expect(String(dispatched[0]?.prompt ?? '')).toContain('cancelled');
  });
});
