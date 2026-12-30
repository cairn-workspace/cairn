import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine, project, provider, session as sessionTable, todo } from '../src/db/schema.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import {
  drainOarSessionFollowups,
  relayOarWorkerInput,
} from '../src/services/oar/oar-worker-dispatch.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
} from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

function createProject(s: TestServer, name: string): string {
  const id = newUuidv7();
  s.db.insert(project).values({ id, name, teamId: s.team.id }).run();
  return id;
}

function seedPiProvider(s: TestServer, providerId: string, modelId: string, modelName: string) {
  s.db
    .insert(provider)
    .values({
      id: `prov-${providerId}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId,
      label: providerId,
      baseUrl: `https://${providerId}.example.com/v1`,
      api: 'openai-completions',
      authHeader: true,
      compat: {},
      models: [{ id: modelId, name: modelName }],
      apiKeyCipher: s.secretBox.seal('test-key'),
      createdBy: s.user.id,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

function seedCodexMachine(s: TestServer, machineId: string) {
  s.db
    .update(machine)
    .set({
      capabilities: {
        osPlatform: 'linux',
        mcpServers: [],
        skills: [],
        runtimes: [
          {
            runtime: 'codex',
            installState: 'available',
            installable: false,
            authState: 'logged_in',
            probedAt: nowMs(),
            models: [{ id: 'gpt-5-3-codex', name: 'GPT-5.3 Codex' }],
          },
        ],
        accounts: {
          codex: {
            activeAccountId: 'acct-codex-1',
            accounts: [{ id: 'acct-codex-1', label: 'Codex', state: 'signed-in', paused: false }],
          },
        },
      },
    })
    .where(eq(machine.id, machineId))
    .run();
}

function insertWorker(
  s: TestServer,
  input: {
    machineId: string;
    status?: (typeof sessionTable.$inferSelect)['status'];
    runtime?: (typeof sessionTable.$inferSelect)['runtime'];
    runEpoch?: number;
  },
): string {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(sessionTable)
    .values({
      id,
      teamId: s.team.id,
      kind: 'worker',
      runtime: input.runtime ?? 'pi',
      machineId: input.machineId,
      status: input.status ?? 'active',
      runEpoch: input.runEpoch ?? 1,
      epochCursors: {},
      createdAt: at,
      updatedAt: at,
    })
    .run();
  return id;
}

function seedLinkedTodo(
  s: TestServer,
  input: { sessionId: string | null; projectId: string; phase?: 'todo' | 'building' | 'done' },
): string {
  const id = newRecordId();
  const at = nowMs();
  s.db
    .insert(todo)
    .values({
      id,
      teamId: s.team.id,
      projectId: input.projectId,
      title: 'worker model switch task',
      spec: 'worker model switch task',
      phase: input.phase ?? 'building',
      phaseAt: at,
      seqNum: 1,
      latestBuildId: input.sessionId,
    })
    .run();
  return id;
}

describe('worker model switching regressions', () => {
  test('GET and PUT /api/oar/sessions/:id/model work for linked and standalone worker sessions', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'wm-session-api' });
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    seedPiProvider(s, 'alpha', 'alpha-1', 'Alpha 1');
    seedPiProvider(s, 'beta', 'beta-2', 'Beta 2');
    const projectId = createProject(s, 'wm-project');

    const linkedSessionId = insertWorker(s, { machineId, status: 'completed', runtime: 'pi' });
    const todoId = seedLinkedTodo(s, { sessionId: linkedSessionId, projectId, phase: 'done' });

    const getLinked = await s.app.request(`/api/oar/sessions/${linkedSessionId}/model`);
    expect(getLinked.status).toBe(200);
    expect(await getLinked.json()).toMatchObject({
      choice: null,
      next: { provider: 'alpha', modelId: 'alpha-1' },
    });

    const putLinked = await s.app.request(`/api/oar/sessions/${linkedSessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'beta', modelId: 'beta-2', thinkingLevel: null },
      }),
    });
    expect(putLinked.status).toBe(200);
    expect(await putLinked.json()).toMatchObject({
      choice: { provider: 'beta', modelId: 'beta-2' },
      next: { provider: 'beta', modelId: 'beta-2' },
    });
    expect(
      s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.routeOverride?.model,
    ).toMatchObject({ provider: 'beta', modelId: 'beta-2' });

    const standaloneSessionId = insertWorker(s, { machineId, status: 'completed', runtime: 'pi' });
    const putStandalone = await s.app.request(`/api/oar/sessions/${standaloneSessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'beta', modelId: 'beta-2', thinkingLevel: null },
      }),
    });
    expect(putStandalone.status).toBe(200);
    expect(await putStandalone.json()).toMatchObject({
      choice: { provider: 'beta', modelId: 'beta-2' },
      next: { provider: 'beta', modelId: 'beta-2' },
    });
    expect(oarStreamStoreOf(s.ctx).readSessionMetadata(standaloneSessionId)?.model).toBe(
      'beta/beta-2',
    );
  });

  test('switching model while warm_idle disposes warm_idle and queues follow-up for new model epoch', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'wm-warm-idle' });
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event: unknown) =>
      events.push(event as Record<string, unknown>),
    );
    seedPiProvider(s, 'alpha', 'alpha-1', 'Alpha 1');
    seedCodexMachine(s, machineId);
    const projectId = createProject(s, 'wm-warm-project');
    const sessionId = insertWorker(s, { machineId, status: 'warm_idle', runtime: 'pi' });
    seedLinkedTodo(s, { sessionId, projectId, phase: 'done' });
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      projectId,
      model: 'alpha/alpha-1',
    });

    const put = await s.app.request(`/api/oar/sessions/${sessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'codex', modelId: 'gpt-5-3-codex', thinkingLevel: null },
      }),
    });
    expect(put.status).toBe(200);
    expect(
      events.some((ev) => ev.type === 'oar.worker.dispose' && ev.sessionId === sessionId),
    ).toBe(true);

    events.length = 0;
    await relayOarWorkerInput(oarWorkerDispatchOf(s.ctx), sessionId, {
      text: 'continue on codex',
      clientMessageId: 'followup-warm-1',
    });
    expect(events.some((ev) => ev.type === 'oar.worker.input')).toBe(false);

    s.db
      .update(sessionTable)
      .set({ status: 'disposed', updatedAt: nowMs() })
      .where(eq(sessionTable.id, sessionId))
      .run();
    await drainOarSessionFollowups(oarWorkerDispatchOf(s.ctx), sessionId);

    const startEvent = events.find((ev) => ev.type === 'oar.worker');
    expect(startEvent).toMatchObject({
      sessionId,
      runtime: 'codex',
      model: 'gpt-5-3-codex',
      runEpoch: 2,
    });
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.runtime,
    ).toBe('codex');
  });

  test('switching active worker to another runtime applies the new runtime when resumed', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'wm-active-switch' });
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event: unknown) =>
      events.push(event as Record<string, unknown>),
    );
    seedPiProvider(s, 'alpha', 'alpha-1', 'Alpha 1');
    seedCodexMachine(s, machineId);
    const projectId = createProject(s, 'wm-active-project');
    const sessionId = insertWorker(s, { machineId, status: 'active', runtime: 'pi' });
    seedLinkedTodo(s, { sessionId, projectId, phase: 'building' });
    oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
      projectId,
      model: 'alpha/alpha-1',
    });

    const put = await s.app.request(`/api/oar/sessions/${sessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'codex', modelId: 'gpt-5-3-codex', thinkingLevel: null },
      }),
    });
    expect(put.status).toBe(200);

    s.db
      .update(sessionTable)
      .set({ status: 'completed', updatedAt: nowMs() })
      .where(eq(sessionTable.id, sessionId))
      .run();
    await relayOarWorkerInput(oarWorkerDispatchOf(s.ctx), sessionId, {
      text: 'next turn on codex',
      clientMessageId: 'followup-active-1',
    });

    const startEvent = events.find((ev) => ev.type === 'oar.worker');
    expect(startEvent).toMatchObject({
      sessionId,
      runtime: 'codex',
      model: 'gpt-5-3-codex',
      runEpoch: 2,
    });
  });

  test('clearing task model override back to project default updates session metadata and next run', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'wm-reset-default' });
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event: unknown) =>
      events.push(event as Record<string, unknown>),
    );
    seedPiProvider(s, 'alpha', 'alpha-1', 'Alpha 1');
    seedPiProvider(s, 'beta', 'beta-2', 'Beta 2');
    const projectId = createProject(s, 'wm-reset-project');
    const sessionId = insertWorker(s, { machineId, status: 'completed', runtime: 'pi' });
    seedLinkedTodo(s, { sessionId, projectId, phase: 'done' });

    await s.app.request(`/api/oar/sessions/${sessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'beta', modelId: 'beta-2', thinkingLevel: null },
      }),
    });
    expect(oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.model).toBe('beta/beta-2');

    const reset = await s.app.request(`/api/oar/sessions/${sessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: null }),
    });
    expect(reset.status).toBe(200);
    expect(oarStreamStoreOf(s.ctx).readSessionMetadata(sessionId)?.model).toBe('alpha/alpha-1');

    await relayOarWorkerInput(oarWorkerDispatchOf(s.ctx), sessionId, {
      text: 'back to project default',
      clientMessageId: 'followup-reset-1',
    });
    const startEvent = events.find((ev) => ev.type === 'oar.worker');
    expect(startEvent?.model).toBe('alpha/alpha-1');
  });

  test('dispatch_worker with explicit model on a new task persists routeOverride.model', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'wm-dispatch-new' });
    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    seedPiProvider(s, 'alpha', 'alpha-1', 'Alpha 1');
    seedPiProvider(s, 'beta', 'beta-2', 'Beta 2');
    const projectId = createProject(s, 'wm-dispatch-project');

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      sessionId: 'coord-session-1',
      attachmentsDir: s.attachmentsDir,
      user: s.user,
      secretBox: s.secretBox,
      machineHub: s.machineHub,
      store: oarStreamStoreOf(s.ctx),
      projectId,
    });
    const dispatchTool = tools.find((tool) => tool.name === 'dispatch_task');
    expect(dispatchTool).toBeDefined();
    const raw = await dispatchTool!.invoke({
      prompt: 'check worker model persistence',
      title: 'persisted model task',
      projectId,
      model: 'beta/beta-2',
    });
    const parsed = JSON.parse(typeof raw === 'string' ? raw : JSON.stringify(raw)) as {
      todoId?: string;
    };
    const createdTodoId = parsed.todoId;
    expect(createdTodoId).toBeTruthy();

    const createdSessionId = s.db
      .select()
      .from(todo)
      .where(eq(todo.id, createdTodoId!))
      .get()?.latestBuildId;
    expect(createdSessionId).toBeTruthy();
    const getModel = await s.app.request(`/api/oar/sessions/${createdSessionId}/model`);
    expect(getModel.status).toBe(200);
    expect(await getModel.json()).toMatchObject({
      choice: { provider: 'beta', modelId: 'beta-2' },
      next: { provider: 'beta', modelId: 'beta-2' },
    });
  });

  test('PUT /api/oar/sessions/:id/model refuses Devin on a runner without it, even when the team still holds a retired Devin key', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'wm-devin-static' });
    s.db
      .insert(provider)
      .values({
        id: 'prov-devin',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'devin',
        label: 'Devin',
        baseUrl: 'https://api.devin.ai',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'swe-2-1', name: 'SWE 2.1' }],
        apiKeyCipher: s.secretBox.seal('devin-key'),
        createdBy: s.user.id,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    s.db
      .update(machine)
      .set({
        capabilities: {
          osPlatform: 'linux',
          mcpServers: [],
          skills: [],
          devin: { installed: false, models: [{ id: 'swe-2-1', name: 'SWE 2.1' }] },
        },
      })
      .where(eq(machine.id, machineId))
      .run();
    const projectId = createProject(s, 'wm-devin-project');
    const sessionId = insertWorker(s, { machineId, status: 'completed', runtime: 'pi' });
    seedLinkedTodo(s, { sessionId, projectId, phase: 'todo' });

    const put = await s.app.request(`/api/oar/sessions/${sessionId}/model`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: { provider: 'devin', modelId: 'swe-2-1', thinkingLevel: null },
      }),
    });
    expect(put.status).toBe(400);
  });
});
