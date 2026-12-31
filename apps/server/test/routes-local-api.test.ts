import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { createProvider } from '../src/accounts/providers/providers.js';
import {
  actionProposal,
  chief,
  chiefThread,
  coordinatorInput,
  schedule,
} from '../src/db/schema.js';
import { createLocalApiApp } from '../src/routes/local-api.js';
import { proposalCardId } from '../src/runtime/actions/action-proposals.js';
import { proposeAction } from '../src/runtime/actions/proposal-store.js';
import { OAR_METERED_DISPATCH_ACTION } from '../src/runtime/oar/oar-worker-dispatch.js';
import { ACTION_PROPOSAL_CARD_MARKER } from '../src/services/coordinator/coordinator-question-store.js';
import { createOrGetQuestion } from '../src/services/coordinator/coordinator-questions.js';
import { ensureChief } from '../src/services/coordinator/service.js';
import { bootServer, postProject, seedRoute, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

afterEach(() => {
  for (const s of servers.splice(0)) s.dispose();
});

function setup(opts?: { token?: string | null; port?: number; withOarWorkers?: boolean }) {
  const s = bootServer();
  servers.push(s);
  const port = opts?.port ?? 48787;
  let token: string | null = opts && 'token' in opts ? (opts.token ?? null) : 'local-secret';
  const app = createLocalApiApp(
    {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      secretBox: s.secretBox,
      vapidKeys: null,
      user: s.user,
      team: s.team,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      ...(opts?.withOarWorkers ? { oarWorkers: () => ({}) as never } : {}),
    },
    {
      port: () => port,
      token: () => token,
    },
  );
  return {
    s,
    app,
    port,
    setToken: (next: string | null) => {
      token = next;
    },
    headers: (extra: Record<string, string> = {}) => ({
      host: `127.0.0.1:${port}`,
      authorization: `Bearer ${token ?? ''}`,
      ...extra,
    }),
  };
}

describe('routes-local-api', () => {
  it('enforces loopback host, absent origin, bearer token, and json content-type guards', async () => {
    const { app, port, headers, setToken } = setup();

    const badOrigin = await app.request('/v1/status', {
      headers: {
        host: `127.0.0.1:${port}`,
        origin: 'http://evil.local',
        authorization: 'Bearer local-secret',
      },
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get('cache-control')).toBe('no-store');

    const badHost = await app.request('/v1/status', {
      headers: { host: 'localhost:80', authorization: 'Bearer local-secret' },
    });
    expect(badHost.status).toBe(403);

    const missingAuth = await app.request('/v1/status', {
      headers: { host: `127.0.0.1:${port}` },
    });
    expect(missingAuth.status).toBe(401);

    const wrongAuth = await app.request('/v1/status', {
      headers: { host: `127.0.0.1:${port}`, authorization: 'Bearer wrong' },
    });
    expect(wrongAuth.status).toBe(401);

    setToken(null);
    const disabledAuth = await app.request('/v1/status', {
      headers: { host: `127.0.0.1:${port}`, authorization: 'Bearer local-secret' },
    });
    expect(disabledAuth.status).toBe(401);

    setToken('local-secret');
    const statusRes = await app.request('/v1/status', { headers: headers() });
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { ok: boolean; port: number };
    expect(statusBody.ok).toBe(true);
    expect(statusBody.port).toBe(port);

    const badCt = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'text/plain' }),
      body: '{"text":"hi"}',
    });
    expect(badCt.status).toBe(415);

    const emptyJson = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: '',
    });
    expect(emptyJson.status).toBe(400);
    expect(await emptyJson.json()).not.toHaveProperty('reason');

    const badJson = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: '{not-json',
    });
    expect(badJson.status).toBe(400);

    const missingRoute = await app.request('/v1/does-not-exist', { headers: headers() });
    expect(missingRoute.status).toBe(404);

    const noProviderRes = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text: 'fails without route' }),
    });
    expect(noProviderRes.status).toBe(409);
    const noProviderBody = (await noProviderRes.json()) as { error: string; reason?: string };
    expect(noProviderBody.reason).toBeDefined();
  });

  it('lists projects, schedules, and pending items', async () => {
    const { s, app, headers } = setup();
    const projectId = await postProject(s.app, 'Local Proj');

    const projectsRes = await app.request('/v1/projects', { headers: headers() });
    expect(projectsRes.status).toBe(200);
    const projects = (await projectsRes.json()) as Array<{ id: string }>;
    expect(projects.some((p) => p.id === projectId)).toBe(true);

    const schedulesRes = await app.request('/v1/schedules', { headers: headers() });
    expect(schedulesRes.status).toBe(200);
    expect(await schedulesRes.json()).toEqual([]);

    const pendingRes = await app.request('/v1/pending', { headers: headers() });
    expect(pendingRes.status).toBe(200);
    expect(await pendingRes.json()).toBeDefined();
  });

  it('sends coordinator messages, handles idempotent replay, and routes project channels', async () => {
    const { s, app, headers } = setup();
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'anthropic',
          label: 'Anthropic',
          baseUrl: 'https://api.anthropic.com',
          api: 'anthropic-messages',
          apiKey: 'sk-ant-api-test-local',
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
        },
      },
    );
    seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-5-5' });
    const now = Date.now();

    const firstRes = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text: 'hello coordinator', clientMessageId: 'cid-1' }),
    });
    expect(firstRes.status).toBe(202);
    const firstBody = (await firstRes.json()) as {
      ok: boolean;
      threadId: string;
      messageId: string;
      clientMessageId: string;
      replayed: boolean;
    };
    expect(firstBody.ok).toBe(true);
    expect(firstBody.replayed).toBe(false);
    expect(firstBody.clientMessageId).toBe('cid-1');

    const replayRes = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text: 'hello coordinator', clientMessageId: 'cid-1' }),
    });
    expect(replayRes.status).toBe(202);
    const replayBody = (await replayRes.json()) as {
      ok: boolean;
      threadId: string;
      replayed: boolean;
    };
    expect(replayBody.ok).toBe(true);
    expect(replayBody.replayed).toBe(true);
    expect(replayBody.threadId).toBe(firstBody.threadId);

    const chanProjectId = await postProject(s.app, 'Channel Proj');

    const chiefRow = s.db.select().from(chief).get();
    expect(chiefRow).toBeDefined();
    if (!chiefRow) return;

    s.db
      .insert(chiefThread)
      .values({
        id: 'thread-proj-chan-1',
        teamId: s.team.id,
        userId: s.user.id,
        chiefId: chiefRow.id,
        projectId: chanProjectId,
        title: 'Channel',
        sessionId: 'sess-proj-chan-1',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const projMsgRes = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text: 'to project channel', projectId: chanProjectId }),
    });
    expect(projMsgRes.status).toBe(202);
    const projMsgBody = (await projMsgRes.json()) as { threadId: string };
    expect(projMsgBody.threadId).toBe('thread-proj-chan-1');

    const replayAcrossProjectRes = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        text: 'hello coordinator',
        projectId: chanProjectId,
        clientMessageId: 'cid-1',
      }),
    });
    expect(replayAcrossProjectRes.status).toBe(202);
    const replayAcrossProjectBody = (await replayAcrossProjectRes.json()) as {
      threadId: string;
      replayed: boolean;
    };
    expect(replayAcrossProjectBody.replayed).toBe(true);
    expect(replayAcrossProjectBody.threadId).toBe(firstBody.threadId);
  });

  it('triggers schedules, answers questions, and responds to approvals with and without card rows', async () => {
    const { s, app, headers } = setup({ withOarWorkers: true });
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'anthropic',
          label: 'Anthropic',
          baseUrl: 'https://api.anthropic.com',
          api: 'anthropic-messages',
          apiKey: 'sk-ant-api-test-local-2',
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
        },
      },
    );
    seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-5-5' });
    const now = Date.now();

    const activeChief = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);

    s.db
      .insert(chiefThread)
      .values({
        id: 'chief-q-1',
        teamId: s.team.id,
        userId: s.user.id,
        chiefId: activeChief.id,
        title: 'Main',
        sessionId: 'sess-q-1',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    s.db
      .insert(schedule)
      .values({
        id: 'sched-local-1',
        teamId: s.team.id,
        chiefThreadId: 'chief-q-1',
        kind: 'cron',
        cron: '0 * * * *',
        tz: 'UTC',
        prompt: 'check',
        enabled: true,
        nextRunAt: now + 60_000,
        createdBy: s.user.id,
        createdAt: now,
      })
      .run();

    const runRes = await app.request('/v1/schedules/sched-local-1/run', {
      method: 'POST',
      headers: headers(),
    });
    expect(runRes.status).toBe(202);
    const runBody = (await runRes.json()) as { ok: boolean };
    expect(runBody.ok).toBe(true);

    const missingQuestionRes = await app.request('/v1/questions/missing-q/answer', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ answers: [{ header: 'Proceed', choices: ['Yes'] }] }),
    });
    expect(missingQuestionRes.status).toBe(404);

    createOrGetQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        threadId: 'chief-q-1',
        requestId: 'q-local-1',
        askedFor: [],
        questions: [
          {
            header: 'Proceed',
            question: 'Proceed?',
            options: [{ label: 'Yes', description: 'Continue' }],
            multiSelect: false,
          },
        ],
      },
    );

    const answerRes = await app.request('/v1/questions/q-local-1/answer', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ answers: [{ header: 'Proceed', choices: ['Yes'] }] }),
    });
    if (answerRes.status !== 200) {
      throw new Error(`answerRes ${answerRes.status}: ${await answerRes.text()}`);
    }
    expect(answerRes.status).toBe(200);
    const answerBody = (await answerRes.json()) as { ok: boolean };
    expect(answerBody.ok).toBe(true);

    const missingApprovalRes = await app.request('/v1/approvals/missing-prop/respond', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ decision: 'accept' }),
    });
    expect(missingApprovalRes.status).toBe(404);

    const cardQuestions = [
      {
        header: 'Push',
        question: 'Allow push?',
        options: [{ label: 'Refuse', description: 'Decline', decision: 'refuse' as const }],
      },
    ];
    const proposed = proposeAction(s.db, {
      teamId: s.team.id,
      threadId: 'chief-q-1',
      scopeProjectId: null,
      actionId: 'coordinator.git_push',
      targetId: 'target-local-1',
      input: {},
      card: cardQuestions,
    });

    createOrGetQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        threadId: 'chief-q-1',
        requestId: proposalCardId(proposed.proposalId),
        askedFor: [`${ACTION_PROPOSAL_CARD_MARKER}${proposed.proposalId}`],
        questions: cardQuestions,
      },
    );

    const approveWithCardRes = await app.request(`/v1/approvals/${proposed.proposalId}/respond`, {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ decision: 'decline' }),
    });
    if (approveWithCardRes.status !== 200) {
      throw new Error(
        `approveWithCardRes ${approveWithCardRes.status}: ${await approveWithCardRes.text()}`,
      );
    }
    expect(approveWithCardRes.status).toBe(200);
    const approveWithCardBody = (await approveWithCardRes.json()) as {
      ok: boolean;
      status: string;
    };
    expect(approveWithCardBody.ok).toBe(true);
    expect(approveWithCardBody.status).toBe('refused');

    s.db
      .insert(actionProposal)
      .values({
        id: 'prop-metered-1',
        teamId: s.team.id,
        actionId: OAR_METERED_DISPATCH_ACTION,
        targetId: 'target-metered-1',
        inputJson: '{}',
        inputHash: 'hash-metered-1',
        status: 'pending',
        expiresAt: now + 60_000,
        createdAt: now,
      })
      .run();

    const approveMeteredRes = await app.request('/v1/approvals/prop-metered-1/respond', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ decision: 'decline' }),
    });
    expect(approveMeteredRes.status).toBe(200);
    const approveMeteredBody = (await approveMeteredRes.json()) as { ok: boolean; status: string };
    expect(approveMeteredBody.ok).toBe(true);
    expect(approveMeteredBody.status).toBe('refused');

    s.db
      .insert(actionProposal)
      .values({
        id: 'prop-local-2',
        teamId: s.team.id,
        actionId: 'coordinator.git_push',
        targetId: 'target-local-2',
        inputJson: '{}',
        inputHash: 'hash-local-2',
        status: 'pending',
        expiresAt: now + 60_000,
        createdAt: now,
      })
      .run();

    const approveNoCardRes = await app.request('/v1/approvals/prop-local-2/respond', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ decision: 'refuse' }),
    });
    expect(approveNoCardRes.status).toBe(200);
    const approveNoCardBody = (await approveNoCardRes.json()) as { ok: boolean; status: string };
    expect(approveNoCardBody.ok).toBe(true);
    expect(approveNoCardBody.status).toBe('refused');
  });

  it('supports origin=typed, GET messages, POST uploads, and POST presence with validation (#8837)', async () => {
    const { s, app, headers } = setup();
    createProvider(
      { db: s.db, box: s.secretBox },
      {
        teamId: s.team.id,
        createdBy: s.user.id,
        body: {
          providerId: 'anthropic',
          label: 'Anthropic',
          baseUrl: 'https://api.anthropic.com',
          api: 'anthropic-messages',
          apiKey: 'sk-ant-api-test-parity',
          models: [{ id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' }],
        },
      },
    );
    seedRoute(s, 'coordinator', { provider: 'anthropic', modelId: 'claude-sonnet-5-5' });

    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64',
    );
    const badUpload = await app.request('/v1/uploads', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ fileName: 'x.png', contentBase64: '!!!not-base64!!!' }),
    });
    expect(badUpload.status).toBe(400);

    const uploadRes = await app.request('/v1/uploads', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        fileName: 'ui-shot.png',
        mimeType: 'image/png',
        contentBase64: pngBytes.toString('base64'),
        scope: 'message',
      }),
    });
    expect(uploadRes.status).toBe(201);
    const uploaded = (await uploadRes.json()) as {
      ok: boolean;
      id: string;
      key: string;
      token: string;
      sizeBytes: number;
    };
    expect(uploaded.ok).toBe(true);
    expect(uploaded.sizeBytes).toBe(pngBytes.byteLength);
    expect(uploaded.token).toBe(`![ui-shot.png](attachment:${uploaded.key})`);

    const sendRes = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({
        text: `check this\n${uploaded.token}`,
        origin: 'typed',
        clientMessageId: 'cid-typed-1',
      }),
    });
    expect(sendRes.status).toBe(202);
    const sent = (await sendRes.json()) as { threadId: string; messageId: string };

    const badOrigin = await app.request('/v1/coordinator/messages', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ text: 'bad', origin: 'spoofed' }),
    });
    expect(badOrigin.status).toBe(400);

    const listRes = await app.request(
      `/v1/coordinator/messages?threadId=${sent.threadId}&limit=10`,
      {
        headers: headers(),
      },
    );
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      threadId: string;
      running: boolean;
      lastTurnError: string | null;
      messages: Array<{ id: string; role: string; origin: string | null; content: unknown }>;
    };
    expect(listed.threadId).toBe(sent.threadId);
    expect(listed.running).toBe(true);
    const userMsg = listed.messages.find((m) => m.id === sent.messageId);
    expect(userMsg?.role).toBe('user');
    expect(userMsg?.origin).toBe('user');
    expect(String(userMsg?.content)).toContain(uploaded.token);

    // Once activeRun clears and coordinator_input is consumed, running must return false
    s.db
      .update(coordinatorInput)
      .set({ state: 'consumed', entryId: 'entry-1' })
      .where(eq(coordinatorInput.threadId, sent.threadId))
      .run();
    s.db
      .update(chiefThread)
      .set({ activeRun: null })
      .where(eq(chiefThread.id, sent.threadId))
      .run();
    const afterDoneRes = await app.request(`/v1/coordinator/messages?threadId=${sent.threadId}`, {
      headers: headers(),
    });
    expect(afterDoneRes.status).toBe(200);
    const afterDone = (await afterDoneRes.json()) as { running: boolean };
    expect(afterDone.running).toBe(false);

    const badLimit = await app.request('/v1/coordinator/messages?limit=999', {
      headers: headers(),
    });
    expect(badLimit.status).toBe(400);

    const awayRes = await app.request('/v1/presence', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ state: 'away', threadId: sent.threadId, idleSec: 2100 }),
    });
    expect(awayRes.status).toBe(200);
    expect(await awayRes.json()).toEqual({ ok: true, accepted: true, state: 'away' });

    const onlineRes = await app.request('/v1/presence', {
      method: 'POST',
      headers: headers({ 'content-type': 'application/json' }),
      body: JSON.stringify({ state: 'online', threadId: sent.threadId }),
    });
    expect(onlineRes.status).toBe(200);
    expect(await onlineRes.json()).toEqual({ ok: true, accepted: true, state: 'online' });
  });
});
