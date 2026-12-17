import { CHIEF_TURN_ERROR_KIND, type MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  chiefMessage,
  chiefThread,
  coordinatorInput,
  machine,
  provider,
  session,
  todo,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { ensureChief } from '../src/services/chief-store.js';
import { applyOarQuotaWait, quotaWaitForSession } from '../src/services/quota-wait.js';
import { writeTopModels } from '../src/services/top-models.js';
import {
  bootServer,
  insertMachine,
  postProject,
  req,
  seedRoute,
  type TestServer,
} from './helpers.js';

function seedProvider(s: TestServer, providerId: string, modelIds: readonly string[]): void {
  const now = Date.now();
  s.db
    .insert(provider)
    .values({
      id: `prov-${providerId}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId,
      label: providerId,
      baseUrl: `https://${providerId}.example.test/v1`,
      api: 'openai-completions',
      authHeader: true,
      compat: {},
      models: modelIds.map((id) => ({ id, name: id })),
      createdBy: s.user.id,
      createdAt: now,
      updatedAt: now,
    })
    .run();
}

function seedQuotaFailedCoordinatorThread(s: TestServer, threadId: string, errorMessage: string) {
  const now = Date.now();
  const chiefRow = ensureChief(s.svc, s.team.id);
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Quota switch test',
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
      sessionId: 'sess-old',
      sessionOpenedAt: now - 10_000,
      activeRun: null,
    })
    .run();
  const userMsgId = `msg-${threadId}`;
  s.db
    .insert(chiefMessage)
    .values({
      id: userMsgId,
      threadId,
      role: 'user',
      content: '帮我继续刚才的任务',
      createdAt: now - 5_000,
    })
    .run();
  const stepId = `step-${threadId}`;
  s.db
    .insert(coordinatorInput)
    .values({
      id: `inp-${threadId}`,
      threadId,
      stepId,
      kind: 'initial',
      content: '帮我继续刚才的任务',
      ownerMessageIds: [userMsgId],
      state: 'consumed',
      entryId: `entry-${threadId}`,
      createdAt: now - 4_000,
    })
    .run();
  s.db
    .insert(chiefMessage)
    .values({
      id: `chief-err-${stepId}`,
      threadId,
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_TURN_ERROR_KIND,
        message: errorMessage,
        providerId: 'prov-relay-a',
        provider: 'relay-a',
        model: 'model-a',
      }),
      createdAt: now - 3_000,
    })
    .run();
  return { userMsgId, stepId };
}

function seedRunnerWithClaudeAndCodebuddy(s: TestServer, name = 'Mac mini') {
  const now = Date.now();
  const machineId = insertMachine(s, { name });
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
        activeAccountId: 'acct-claude-1',
        accounts: [
          {
            id: 'acct-claude-1',
            label: 'Claude Account',
            state: 'limited',
            paused: false,
            limitedUntil: now + 3_600_000,
          },
        ],
      },
      codebuddy: {
        activeAccountId: 'acct-codebuddy-1',
        accounts: [
          {
            id: 'acct-codebuddy-1',
            label: 'CodeBuddy Account',
            state: 'signed-in',
            paused: false,
          },
        ],
      },
    },
  };
  s.db
    .update(machine)
    .set({
      online: true,
      lastSeenAt: now,
      capabilities,
      tokenHash: sha256Hex(`token-${machineId}`),
    })
    .where(eq(machine.id, machineId))
    .run();
  return machineId;
}

describe('quota exhausted -> switch model and continue', () => {
  test('Coordinator thread exposes quota outage, offers replacement model choices, and POST /model switches & reruns', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    seedProvider(s, 'relay-a', ['model-a']);
    seedProvider(s, 'relay-b', ['model-b']);
    seedRoute(s, 'coordinator', { provider: 'relay-a', modelId: 'model-a' });
    writeTopModels(s.db, s.team.id, [
      { provider: 'relay-a', modelId: 'model-a', thinkingLevel: null },
      { provider: 'relay-b', modelId: 'model-b', thinkingLevel: null },
    ]);

    const threadId = 'thread-quota-rerun';
    const { stepId } = seedQuotaFailedCoordinatorThread(
      s,
      threadId,
      'Your credit balance is too low to access the API.',
    );

    const chiefDefaultBefore = await req(s.app, 'GET', `/api/teams/${s.team.id}/chief`);
    expect(chiefDefaultBefore.status).toBe(200);
    expect(
      ((await chiefDefaultBefore.json()) as { outage: { reason: string } | null }).outage?.reason,
    ).toBe('quota');

    const chiefBefore = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief?threadId=${threadId}`,
    );
    expect(chiefBefore.status).toBe(200);
    const chiefBeforeJson = (await chiefBefore.json()) as {
      outage: { reason: string } | null;
      conversationModel: { out: { provider: string; reason: string } | null } | null;
    };
    expect(chiefBeforeJson.outage?.reason).toBe('quota');
    expect(chiefBeforeJson.conversationModel?.out).toMatchObject({
      provider: 'relay-a',
      reason: 'quota',
    });

    const choicesRes = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model-choices`,
    );
    expect(choicesRes.status).toBe(200);
    const choicesJson = (await choicesRes.json()) as {
      models: Array<{ provider: string; modelId: string }>;
    };
    expect(choicesJson.models).toEqual([
      expect.objectContaining({ provider: 'relay-b', modelId: 'model-b' }),
    ]);

    const pickRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model`,
      { provider: 'relay-b', modelId: 'model-b', thinkingLevel: null },
    );
    const pickBody = await pickRes.json();
    expect({ status: pickRes.status, body: pickBody }).toEqual({
      status: 202,
      body: { mode: 'rerun' },
    });

    const errRow = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, `chief-err-${stepId}`))
      .get();
    expect(errRow).toBeUndefined();

    const pendingInputs = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, threadId))
      .all()
      .filter((row) => row.state === 'pending');
    expect(pendingInputs.length).toBeGreaterThanOrEqual(1);

    const chiefAfter = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief?threadId=${threadId}`,
    );
    expect(chiefAfter.status).toBe(200);
    const chiefAfterJson = (await chiefAfter.json()) as {
      outage: { reason: string } | null;
      conversationModel: {
        next: { provider: string; modelId: string } | null;
        out: unknown;
      } | null;
    };
    expect(chiefAfterJson.outage).toBeNull();
    expect(chiefAfterJson.conversationModel?.next).toEqual({
      provider: 'relay-b',
      modelId: 'model-b',
    });
    expect(chiefAfterJson.conversationModel?.out).toBeNull();
  });

  test('Coordinator PUT /model clears stale quota outage immediately after switching away', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    seedProvider(s, 'relay-a', ['model-a']);
    seedProvider(s, 'relay-b', ['model-b']);
    seedRoute(s, 'coordinator', { provider: 'relay-a', modelId: 'model-a' });

    const threadId = 'thread-quota-put';
    seedQuotaFailedCoordinatorThread(s, threadId, 'Monthly quota exhausted for relay-a');

    const putRes = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model`,
      { model: { provider: 'relay-b', modelId: 'model-b', thinkingLevel: null } },
    );
    expect(putRes.status).toBe(200);
    const putJson = (await putRes.json()) as {
      next: { provider: string; modelId: string } | null;
      out: unknown;
    };
    expect(putJson.next).toEqual({ provider: 'relay-b', modelId: 'model-b' });
    expect(putJson.out).toBeNull();

    const chiefAfter = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief?threadId=${threadId}`,
    );
    const chiefAfterJson = (await chiefAfter.json()) as { outage: unknown };
    expect(chiefAfterJson.outage).toBeNull();
  });

  test('rate-limited worker session switches to CodeBuddy via PUT /api/todos/:id/model and immediately hands off to continue', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunnerWithClaudeAndCodebuddy(s);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );

    const projectId = await postProject(s.app, 'quota-worker-proj', {
      localPath: '/tmp/cairn-quota-worker-proj',
    });
    const createdTodoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: 'Fix quota handoff',
      spec: 'Finish the patch',
    });
    expect(createdTodoRes.status).toBe(201);
    const createdTodo = (await createdTodoRes.json()) as { id: string };

    const sessionId = 'sess-rate-limited-1';
    const now = Date.now();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'claude-native-1',
        machineId,
        projectId,
        status: 'rate_limited',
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
      .where(eq(todo.id, createdTodo.id))
      .run();

    applyOarQuotaWait(
      { db: s.db, hub: s.hub, user: s.user },
      {
        sessionId,
        teamId: s.team.id,
        block: {
          kind: 'quota',
          providerId: 'claude-code',
          label: 'Claude Code',
          reason: 'usage limit reached',
          retryAfterMs: 3_600_000,
        },
      },
    );

    const modelBefore = await req(s.app, 'GET', `/api/todos/${createdTodo.id}/model`);
    expect(modelBefore.status).toBe(200);
    const modelBeforeJson = (await modelBefore.json()) as {
      out: { provider: string; reason: string } | null;
    };
    expect(modelBeforeJson.out).toMatchObject({ provider: 'claude-code', reason: 'quota' });

    const switchRes = await req(s.app, 'PUT', `/api/todos/${createdTodo.id}/model`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(switchRes.status).toBe(200);
    const switchJson = (await switchRes.json()) as {
      next: { provider: string; modelId: string } | null;
      out: unknown;
    };
    expect(switchJson.next).toEqual({ provider: 'codebuddy', modelId: 'hy4flash-free' });
    expect(switchJson.out).toBeNull();

    const updatedSession = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(updatedSession?.status).toBe('opening');
    expect(updatedSession?.runtime).toBe('codebuddy');
    expect(updatedSession?.runEpoch).toBe(2);
    expect(updatedSession?.runtimeSessionId).toBeNull();
    expect(quotaWaitForSession({ db: s.db }, sessionId)).toBeNull();

    const handoffEvent = events.find((ev) => ev.type === 'oar.worker');
    expect(handoffEvent).toMatchObject({
      type: 'oar.worker',
      sessionId,
      runtime: 'codebuddy',
      model: 'hy4flash-free',
      accountId: 'acct-codebuddy-1',
      runEpoch: 2,
    });
  });

  test('POST /api/oar/sessions/:id/handoff accepts a new model and continues on the replacement runtime', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunnerWithClaudeAndCodebuddy(s, 'Mac mini handoff');
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );

    const sessionId = 'sess-rate-limited-handoff';
    const now = Date.now();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'claude-native-2',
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

    const res = await req(s.app, 'POST', `/api/oar/sessions/${sessionId}/handoff`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      sessionId: string;
      runEpoch: number;
      machineId: string;
      status: string;
    };
    expect(body).toMatchObject({
      sessionId,
      runEpoch: 2,
      machineId,
      status: 'opening',
    });

    const updated = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(updated?.runtime).toBe('codebuddy');
    expect(updated?.runtimeSessionId).toBeNull();
    expect(
      events.find((ev) => ev.type === 'oar.worker' && ev.sessionId === sessionId),
    ).toMatchObject({
      runtime: 'codebuddy',
      model: 'hy4flash-free',
      accountId: 'acct-codebuddy-1',
    });
  });

  test('rate-limited worker switched while offline resumes on the new runtime & model on follow-up without leaking old accountId', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunnerWithClaudeAndCodebuddy(s, 'Mac mini offline');

    const sessionId = 'sess-rate-limited-offline';
    const now = Date.now();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'claude-native-3',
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

    const putRes = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(putRes.status).toBe(200);

    const afterOfflineSwitch = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(afterOfflineSwitch?.status).toBe('rate_limited');
    expect(afterOfflineSwitch?.runtime).toBe('codebuddy');
    expect(afterOfflineSwitch?.runtimeSessionId).toBeNull();

    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );

    const inputRes = await req(s.app, 'POST', `/api/oar/sessions/${sessionId}/input`, {
      text: '换个模型继续完成',
      clientMessageId: 'followup-after-quota-switch',
    });
    expect(inputRes.status).toBe(200);

    const resumed = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(resumed?.status).toBe('opening');
    expect(resumed?.runtime).toBe('codebuddy');
    expect(resumed?.runEpoch).toBe(2);
    expect(resumed?.runtimeSessionId).toBeNull();

    const dispatched = events.find((ev) => ev.type === 'oar.worker' && ev.sessionId === sessionId);
    expect(dispatched).toMatchObject({
      runtime: 'codebuddy',
      model: 'hy4flash-free',
      runEpoch: 2,
      prompt: '换个模型继续完成',
      accountId: 'acct-codebuddy-1',
    });
  });

  test('rolling-upgrade runner reporting codebuddy only in runtimes (no accounts.codebuddy key) still accepts codebuddy handoff', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const now = Date.now();
    const machineId = insertMachine(s, { name: 'Legacy daemon runner' });
    const legacyCaps: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      runtimes: [
        {
          runtime: 'claude',
          installState: 'available',
          installable: true,
          authState: 'logged_in',
          models: [{ id: 'claude-sonnet', name: 'Claude Sonnet' }],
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
          activeAccountId: 'acct-claude-1',
          accounts: [
            {
              id: 'acct-claude-1',
              label: 'Claude Primary',
              identity: 'claude@example.test',
              plan: 'Max',
              state: 'limited',
              paused: false,
            },
          ],
        },
      },
    };
    s.db
      .update(machine)
      .set({ online: true, lastSeenAt: now, capabilities: legacyCaps })
      .where(eq(machine.id, machineId))
      .run();
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );

    const sessionId = 'sess-legacy-codebuddy';
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'claude-native-legacy',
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

    const res = await req(s.app, 'POST', `/api/oar/sessions/${sessionId}/handoff`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(res.status).toBe(200);
    expect(
      events.find((ev) => ev.type === 'oar.worker' && ev.sessionId === sessionId),
    ).toMatchObject({
      runtime: 'codebuddy',
      model: 'hy4flash-free',
    });
  });

  test('POST /api/oar/sessions/:id/handoff with model: null resets to team default model instead of keeping rate-limited runtime', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunnerWithClaudeAndCodebuddy(s, 'Mac mini default reset');
    seedRoute(s, 'session', { provider: 'codebuddy', modelId: 'hy4flash-free', machineId });
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );

    const sessionId = 'sess-handoff-reset-default';
    const now = Date.now();
    s.db
      .insert(session)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'claude-native-reset',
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

    const res = await req(s.app, 'POST', `/api/oar/sessions/${sessionId}/handoff`, {
      model: null,
    });
    expect(res.status).toBe(200);
    expect(
      events.find((ev) => ev.type === 'oar.worker' && ev.sessionId === sessionId),
    ).toMatchObject({
      runtime: 'codebuddy',
      model: 'hy4flash-free',
      accountId: 'acct-codebuddy-1',
    });
  });
});
