import type { MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import { machine, session, todo } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

function seedRunner(s: TestServer): string {
  const now = Date.now();
  const machineId = insertMachine(s, { name: 'runner-todo-model' });
  const capabilities: MachineCapabilities = {
    mcpServers: [],
    skills: [],
    runnerProtocolVersion: 6,
    runtimes: [
      {
        runtime: 'claude',
        installState: 'available',
        installable: true,
        authState: 'logged_in',
        models: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' }],
        probedAt: now,
      },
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
      claude: {
        activeAccountId: 'acct-claude',
        accounts: [{ id: 'acct-claude', label: 'Claude', state: 'signed-in', paused: false }],
      },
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
  return machineId;
}

async function stoppedTaskOnClaude(
  s: TestServer,
  projectId: string,
  machineId: string,
  sessionId: string,
): Promise<string> {
  const createdRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: sessionId,
    spec: 'spec',
  });
  expect(createdRes.status).toBe(201);
  const created = (await createdRes.json()) as { id: string };
  const now = Date.now();
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      projectId,
      kind: 'worker',
      runtime: 'claude',
      runtimeSessionId: `native-${sessionId}`,
      machineId,
      status: 'rate_limited',
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: now - 5_000,
      updatedAt: now - 1_000,
    })
    .run();
  oarStreamStoreOf(s.ctx).writeSessionMetadata(sessionId, {
    prompt: 'finish the task',
    accountId: 'acct-claude',
  });
  s.db
    .update(todo)
    .set({ latestBuildId: sessionId, phase: 'building' })
    .where(eq(todo.id, created.id))
    .run();
  return created.id;
}

async function noticeProvider(s: TestServer, sessionId: string): Promise<string> {
  const res = await req(s.app, 'GET', `/api/oar/sessions/${sessionId}`);
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    session: { status: string; runtime: string; account?: { vendor: string } | null };
  };
  expect(body.session.status).toBe('rate_limited');
  return body.session.account?.vendor ?? body.session.runtime;
}

describe('PUT /api/oar/sessions/:id/model', () => {
  test('a stopped task names the provider that ran out until its switch to another provider has moved it', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunner(s);
    const projectId = await postProject(s.app, 'todo-model-pending-switch');
    const codebuddy = { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null };

    await stoppedTaskOnClaude(s, projectId, machineId, 'sess-switch-failed');
    const failed = await req(s.app, 'PUT', '/api/oar/sessions/sess-switch-failed/model', {
      model: codebuddy,
    });
    expect(failed.status).toBe(200);
    expect(await noticeProvider(s, 'sess-switch-failed')).toBe('claude');

    s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
    let summaryStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      summaryStarted = resolve;
    });
    let finishSummary!: (brief: string | null) => void;
    s.ctx.oarHandoffSummarize = () => {
      summaryStarted();
      return new Promise((resolve) => {
        finishSummary = resolve;
      });
    };
    await stoppedTaskOnClaude(s, projectId, machineId, 'sess-switch-pending');
    const switching = req(s.app, 'PUT', '/api/oar/sessions/sess-switch-pending/model', {
      model: codebuddy,
    });
    await started;
    expect(await noticeProvider(s, 'sess-switch-pending')).toBe('claude');

    finishSummary(null);
    expect((await switching).status).toBe(200);
    const moved = s.db.select().from(session).where(eq(session.id, 'sess-switch-pending')).get();
    expect(moved).toMatchObject({ status: 'opening', runtime: 'codebuddy', runEpoch: 2 });
  });

  test('hands off only when linked worker session is rate_limited and model actually changed', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunner(s);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );
    const projectId = await postProject(s.app, 'todo-model-handoff');
    const now = Date.now();

    const makeTodoWithSession = async (
      title: string,
      sessionId: string,
      status: 'active' | 'rate_limited',
    ) => {
      const createdRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title,
        spec: 'spec',
      });
      expect(createdRes.status).toBe(201);
      const created = (await createdRes.json()) as { id: string };
      s.db
        .insert(session)
        .values({
          id: sessionId,
          teamId: s.team.id,
          projectId,
          kind: 'worker',
          runtime: 'claude',
          runtimeSessionId: `native-${sessionId}`,
          machineId,
          status,
          runEpoch: 1,
          nextGlobalSeq: 1,
          epochCursors: {},
          checkpointEveryRecords: 1000,
          createdAt: now - 5_000,
          updatedAt: now - 1_000,
        })
        .run();
      s.db
        .update(todo)
        .set({ latestBuildId: sessionId, phase: 'building' })
        .where(eq(todo.id, created.id))
        .run();
      return created.id;
    };

    await makeTodoWithSession('active todo', 'sess-todo-active', 'active');
    const activeRes = await req(s.app, 'PUT', '/api/oar/sessions/sess-todo-active/model', {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(activeRes.status).toBe(200);
    const activeAfter = s.db.select().from(session).where(eq(session.id, 'sess-todo-active')).get();
    expect(activeAfter?.status).toBe('active');
    expect(activeAfter?.runEpoch).toBe(1);
    expect(events.some((ev) => ev.type === 'oar.worker')).toBe(false);

    await makeTodoWithSession('same model todo', 'sess-todo-same', 'rate_limited');
    s.db
      .update(session)
      .set({ runtime: 'codebuddy' })
      .where(eq(session.id, 'sess-todo-same'))
      .run();
    oarStreamStoreOf(s.ctx).writeSessionMetadata('sess-todo-same', {
      model: 'hy4flash-free',
      modelChoice: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    const sameRes = await req(s.app, 'PUT', '/api/oar/sessions/sess-todo-same/model', {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(sameRes.status).toBe(200);
    const sameAfter = s.db.select().from(session).where(eq(session.id, 'sess-todo-same')).get();
    expect(sameAfter?.status).toBe('rate_limited');
    expect(sameAfter?.runEpoch).toBe(1);
    expect(events.some((ev) => ev.type === 'oar.worker')).toBe(false);

    await makeTodoWithSession('switch todo', 'sess-todo-switch', 'rate_limited');
    const switchRes = await req(s.app, 'PUT', '/api/oar/sessions/sess-todo-switch/model', {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(switchRes.status).toBe(200);
    const switchAfter = s.db.select().from(session).where(eq(session.id, 'sess-todo-switch')).get();
    expect(switchAfter?.status).toBe('opening');
    expect(switchAfter?.runtime).toBe('codebuddy');
    expect(switchAfter?.runEpoch).toBe(2);
    expect(
      events.some((ev) => ev.type === 'oar.worker' && ev.sessionId === 'sess-todo-switch'),
    ).toBe(true);
  });
  test('GET and PUT /api/todos/:id/model are retired and return 404', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const projectId = await postProject(s.app, 'todo-model-retired');
    const createdRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'retired route check',
      spec: 'spec',
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { id: string };
    const getRes = await req(s.app, 'GET', `/api/todos/${created.id}/model`);
    expect(getRes.status).toBe(404);
    const putRes = await req(s.app, 'PUT', `/api/todos/${created.id}/model`, { model: null });
    expect(putRes.status).toBe(404);
  });
});
