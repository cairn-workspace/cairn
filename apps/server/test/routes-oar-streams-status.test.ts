import { type MachineCapabilities, newChiefThreadId, type OarSessionStatus } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test } from 'vitest';
import {
  attachment as attachmentTable,
  chiefMessage as chiefMessageTable,
  chiefThread as chiefThreadTable,
  machine as machineTable,
  notification as notificationTable,
  project as projectTable,
  providerCredentialState,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { newRecordId, newUuidv7, nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { askQuestionContentOf } from '../src/services/coordinator/coordinator-question-store.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { oarApprovalCardId } from '../src/services/oar/oar-control-plane-hooks.js';
import { DEFAULT_QUOTA_COOLDOWN_MS } from '../src/services/oar/worker-dispatch-runner-selection.js';
import { bootServer, insertMachine, req, type TestServer } from './helpers.js';

function activeQuotaCooldownUntil(
  db: TestServer['db'],
  teamId: string,
  providerKey: string,
): number | null {
  const row = db
    .select()
    .from(providerCredentialState)
    .where(
      and(
        eq(providerCredentialState.provider, providerKey),
        eq(providerCredentialState.credentialFingerprint, `${teamId}:${providerKey}`),
      ),
    )
    .get();
  if (row === undefined || row.state !== 'usage_limit') return null;
  const until =
    typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)
      ? row.resetAt
      : row.updatedAt + DEFAULT_QUOTA_COOLDOWN_MS;
  return until > Date.now() ? until : null;
}

describe('routes-oar-streams worker status sync and quota exit', () => {
  test.each([
    {
      reported: 'rate_limited',
      expectedPhase: 'needs_input',
      expectsCooldown: true,
      closesCard: false,
    },
    {
      reported: 'interrupted',
      expectedPhase: 'needs_input',
      expectsCooldown: false,
      closesCard: false,
    },
    {
      reported: 'disposed',
      expectedPhase: 'needs_input',
      expectsCooldown: false,
      closesCard: false,
    },
    {
      reported: 'failed',
      expectedPhase: 'needs_input',
      expectsCooldown: false,
      closesCard: false,
    },
    {
      reported: 'completed',
      expectedPhase: 'needs_input',
      expectsCooldown: false,
      closesCard: false,
    },
    {
      reported: 'waiting_question',
      expectedPhase: 'needs_input',
      expectsCooldown: false,
      closesCard: false,
    },
  ] as ReadonlyArray<{
    reported: OarSessionStatus;
    expectedPhase: string;
    expectsCooldown: boolean;
    closesCard: boolean;
  }>)(
    'POST /api/machine/oar/sessions/:id/status ($reported) syncs todo phase ($expectedPhase) and card lifecycle',
    async ({ reported, expectedPhase, expectsCooldown, closesCard }) => {
      const s = await bootServer();
      try {
        const now = Date.now();
        const mId = insertMachine(s, { name: `runner-${reported}` });
        const mToken = `token-${reported}`;
        s.db
          .update(machineTable)
          .set({ tokenHash: sha256Hex(mToken) })
          .where(eq(machineTable.id, mId))
          .run();
        const projectId = `proj-${reported}`;
        const sessionId = `sess-${reported}`;
        const todoId = `todo-${reported}`;
        s.db
          .insert(projectTable)
          .values({ id: projectId, teamId: s.team.id, name: projectId })
          .run();
        s.db
          .insert(sessionTable)
          .values({
            id: sessionId,
            teamId: s.team.id,
            projectId,
            kind: 'worker',
            runtime: 'devin',
            machineId: mId,
            status: 'active',
            runEpoch: 1,
            epochCursors: {},
            createdAt: now,
            updatedAt: now,
          })
          .run();
        s.db
          .insert(todoTable)
          .values({
            id: todoId,
            teamId: s.team.id,
            projectId,
            seqNum: 1,
            title: `worker task ${reported}`,
            spec: 'test',
            phase: 'building',
            phaseAt: now,
            latestBuildId: sessionId,
            createdBy: s.user.id,
            v: 1,
          })
          .run();

        const pendingApproval = s.app.request('/api/machine/oar/approvals', {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sessionId,
            runEpoch: 1,
            requestId: `req-${reported}`,
            type: 'exec_command',
            text: `Approve ${reported}?`,
          }),
        });
        const cardId = oarApprovalCardId(sessionId, `req-${reported}`);
        let cardRow: typeof chiefMessageTable.$inferSelect | undefined;
        for (let i = 0; i < 40; i += 1) {
          cardRow = s.db
            .select()
            .from(chiefMessageTable)
            .where(eq(chiefMessageTable.id, cardId))
            .get();
          if (cardRow !== undefined) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        expect(askQuestionContentOf(cardRow?.content)?.status).toBe('pending');

        const res = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${mToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            sessionId,
            status: reported,
            runEpoch: 1,
          }),
        });
        expect(res.status).toBe(200);

        const row = s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
        expect(row?.phase).toBe(expectedPhase);

        const updatedCard = s.db
          .select()
          .from(chiefMessageTable)
          .where(eq(chiefMessageTable.id, cardId))
          .get();
        if (closesCard) {
          expect(askQuestionContentOf(updatedCard?.content)?.status).not.toBe('pending');
          await pendingApproval;
        } else {
          expect(askQuestionContentOf(updatedCard?.content)?.status).toBe('pending');
        }

        if (expectsCooldown) {
          expect(activeQuotaCooldownUntil(s.db, s.team.id, 'devin')).not.toBeNull();
        }
      } finally {
        s.dispose();
      }
    },
  );
});

describe('PUT /api/oar/sessions/:id/model handoff rules', () => {
  function seedRunner(s: ReturnType<typeof bootServer>) {
    const now = Date.now();
    const machineId = insertMachine(s, { name: 'runner-model-put' });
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
      .update(machineTable)
      .set({ online: true, lastSeenAt: now, capabilities })
      .where(eq(machineTable.id, machineId))
      .run();
    return machineId;
  }

  test('hands off immediately when rate_limited session switches to a different model', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunner(s);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );
    const now = Date.now();
    const sessionId = 'sess-put-handoff';
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'native-1',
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

    const res = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(res.status).toBe(200);
    const updated = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(updated?.status).toBe('opening');
    expect(updated?.runtime).toBe('codebuddy');
    expect(updated?.runEpoch).toBe(2);
    expect(events.some((ev) => ev.type === 'oar.worker' && ev.sessionId === sessionId)).toBe(true);
  });

  test('does not hand off when rate_limited session receives the same unchanged model', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunner(s);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );
    const now = Date.now();
    const sessionId = 'sess-put-unchanged';
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codebuddy',
        runtimeSessionId: 'native-2',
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
      model: 'hy4flash-free',
      modelChoice: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });

    const res = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(res.status).toBe(200);
    const updated = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(updated?.status).toBe('rate_limited');
    expect(updated?.runEpoch).toBe(1);
    expect(events.some((ev) => ev.type === 'oar.worker')).toBe(false);
  });

  test('does not hand off when an active non-rate-limited session switches models', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const machineId = seedRunner(s);
    const events: Array<Record<string, unknown>> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (ev) =>
      events.push(ev as Record<string, unknown>),
    );
    const now = Date.now();
    const sessionId = 'sess-put-active';
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        runtimeSessionId: 'native-3',
        machineId,
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        checkpointEveryRecords: 1000,
        createdAt: now - 5_000,
        updatedAt: now - 1_000,
      })
      .run();

    const res = await req(s.app, 'PUT', `/api/oar/sessions/${sessionId}/model`, {
      model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
    });
    expect(res.status).toBe(200);
    const updated = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
    expect(updated?.status).toBe('active');
    expect(updated?.runEpoch).toBe(1);
    expect(events.some((ev) => ev.type === 'oar.worker')).toBe(false);
  });
});

describe('routes-oar-streams question parking and attachment surfacing', () => {
  const OWNER_TOKEN = 'owner-token-routes-oar-streams-questions';

  function authHeaders(token: string) {
    return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  }

  function setupWorker(s: TestServer, suffix: string) {
    const machineId = insertMachine(s, { name: `runner-stream-${suffix}` });
    const mToken = `machine-token-${machineId}`;
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(mToken) })
      .where(eq(machineTable.id, machineId))
      .run();
    const projectId = newUuidv7();
    s.db
      .insert(projectTable)
      .values({ id: projectId, name: `proj-stream-${suffix}`, teamId: s.team.id })
      .run();
    const chiefRow = ensureChief({ db: s.db, hub: s.ctx.hub, user: s.user }, s.team.id);
    const threadId = newChiefThreadId(newUuidv7());
    const now = nowMs();
    s.db
      .insert(chiefThreadTable)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        projectId,
        title: `Stream Thread ${suffix}`,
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
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: `stream-task-${suffix}`,
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: sessionId,
      })
      .run();
    return { machineId, mToken, threadId, sessionId, todoId };
  }

  test('surfaces attachments via convHub strictly before the question card and answers without parking when owner replies in time', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    const { mToken, threadId, sessionId } = setupWorker(s, 'attach-and-answer');
    const convEvents: Array<Record<string, unknown>> = [];
    s.ctx.convHub?.subscribe(threadId, {
      async send(event) {
        convEvents.push(event as Record<string, unknown>);
      },
    });

    const imgRes = await s.app.request('/api/machine/oar/attachments', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'att-stream-1',
        fileName: 'preview.png',
        contentBase64: Buffer.from(
          '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
          'hex',
        ).toString('base64'),
      }),
    });
    expect(imgRes.status).toBe(200);
    const img = (await imgRes.json()) as { id: string; token: string };

    const futureTs = Date.now() + 5_000;
    s.db
      .update(attachmentTable)
      .set({ createdAt: futureTs })
      .where(eq(attachmentTable.id, img.id))
      .run();

    const pending = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-stream-attach-1',
        questions: [
          {
            header: 'Choice',
            question: `Inspect preview:\n\n${img.token}`,
            options: [{ label: 'Ship it' }],
          },
        ],
      }),
    });

    let cardRow: typeof chiefMessageTable.$inferSelect | undefined;
    for (let i = 0; i < 40; i += 1) {
      cardRow = s.db
        .select()
        .from(chiefMessageTable)
        .where(eq(chiefMessageTable.id, 'req-stream-attach-1'))
        .get();
      if (cardRow) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(cardRow).toBeTruthy();

    const attachMsgRow = s.db
      .select()
      .from(chiefMessageTable)
      .where(eq(chiefMessageTable.id, `worker-attach-${img.id}`))
      .get();
    expect(attachMsgRow).toBeTruthy();
    expect(cardRow!.createdAt).toBeGreaterThan(attachMsgRow!.createdAt);
    expect(
      convEvents.some(
        (ev) =>
          ev.type === 'message' &&
          (ev.message as { id?: string } | undefined)?.id === `worker-attach-${img.id}`,
      ),
    ).toBe(true);

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-stream-attach-1/answer`,
      {
        method: 'POST',
        headers: authHeaders(OWNER_TOKEN),
        body: JSON.stringify({ answers: [{ header: 'Choice', choices: ['Ship it'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);

    const toolRes = await pending;
    expect(toolRes.status).toBe(200);
    const toolBody = (await toolRes.json()) as {
      requestId: string;
      answer?: string;
      parked?: boolean;
    };
    expect(toolBody.parked).toBeUndefined();
    expect(toolBody.answer).toContain('Ship it');
  });

  test('parks ask_user after parkMs, persists parkedAt, and keeps card pending with todo needs_input on completion', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    s.ctx.oarQuestionParkMs = 60;
    const { mToken, sessionId, todoId } = setupWorker(s, 'park-timeout');

    const parkedRes = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-stream-park-1',
        questions: [{ header: 'Choice', question: 'Proceed?', options: [{ label: 'Yes' }] }],
      }),
    });
    expect(parkedRes.status).toBe(200);
    const parkedBody = (await parkedRes.json()) as {
      requestId: string;
      parked?: boolean;
      reason?: string;
    };
    expect(parkedBody.requestId).toBe('req-stream-park-1');
    expect(parkedBody.parked).toBe(true);
    expect(parkedBody.reason).toBeTruthy();

    const persisted = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessageTable)
        .where(eq(chiefMessageTable.id, 'req-stream-park-1'))
        .get()?.content,
    );
    expect(persisted?.status).toBe('pending');
    expect(typeof persisted?.parkedAt).toBe('number');

    const statusRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    expect(statusRes.status).toBe(200);

    const afterComplete = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessageTable)
        .where(eq(chiefMessageTable.id, 'req-stream-park-1'))
        .get()?.content,
    );
    expect(afterComplete?.status).toBe('pending');
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase).toBe(
      'needs_input',
    );
  });

  test('warm_idle disposal keeps parked ask_user card pending and todo needs_input, and answering resumes epoch 2', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    s.ctx.oarQuestionParkMs = 40;
    const { machineId, mToken, threadId, sessionId, todoId } = setupWorker(s, 'warm-idle-parked');
    const dispatchedEvents: Array<Record<string, unknown>> = [];
    onTestFinished(
      s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
        dispatchedEvents.push(event as Record<string, unknown>);
      }),
    );

    const askRes = await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-warm-idle-park-1',
        questions: [
          {
            header: '原型确认',
            question: '请问选用方案 A 还是方案 B？',
            options: [{ label: '方案 A' }, { label: '方案 B' }],
          },
        ],
      }),
    });
    expect(askRes.status).toBe(200);
    expect(((await askRes.json()) as { parked?: boolean }).parked).toBe(true);

    expect(
      (
        await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
          method: 'POST',
          headers: authHeaders(mToken),
          body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
          method: 'POST',
          headers: authHeaders(mToken),
          body: JSON.stringify({ sessionId, runEpoch: 1, status: 'warm_idle' }),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
          method: 'POST',
          headers: authHeaders(mToken),
          body: JSON.stringify({ sessionId, runEpoch: 1, status: 'disposed' }),
        })
      ).status,
    ).toBe(200);

    const cardAfterDispose = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessageTable)
        .where(eq(chiefMessageTable.id, 'req-warm-idle-park-1'))
        .get()?.content,
    );
    expect(cardAfterDispose?.status).toBe('pending');
    expect(typeof cardAfterDispose?.parkedAt).toBe('number');
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase).toBe(
      'needs_input',
    );

    const answerRes = await s.app.request(
      `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/req-warm-idle-park-1/answer`,
      {
        method: 'POST',
        headers: authHeaders(OWNER_TOKEN),
        body: JSON.stringify({ answers: [{ header: '原型确认', choices: ['方案 B'] }] }),
      },
    );
    expect(answerRes.status).toBe(200);
    expect(
      dispatchedEvents.some(
        (ev) => ev.type === 'oar.worker' && ev.sessionId === sessionId && ev.runEpoch === 2,
      ),
    ).toBe(true);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase).toBe(
      'building',
    );
  });

  test('waiting_question -> completed race auto-parks pending ask_user card and keeps todo needs_input', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    s.ctx.oarQuestionParkMs = 15_000;
    const { mToken, sessionId, todoId } = setupWorker(s, 'wq-race-complete');

    const pendingAsk = s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-wq-race-1',
        questions: [{ header: '方案', question: '确认继续？', options: [{ label: '确认' }] }],
      }),
    });
    for (let i = 0; i < 40; i += 1) {
      const row = s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get();
      if (row?.status === 'waiting_question') break;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('waiting_question');

    const completeRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    expect(completeRes.status).toBe(200);

    const cardAfterRace = askQuestionContentOf(
      s.db.select().from(chiefMessageTable).where(eq(chiefMessageTable.id, 'req-wq-race-1')).get()
        ?.content,
    );
    expect(cardAfterRace?.status).toBe('pending');
    expect(typeof cardAfterRace?.parkedAt).toBe('number');
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase).toBe(
      'needs_input',
    );
    const askOutcome = await pendingAsk;
    expect(askOutcome.status).toBe(200);
    expect(((await askOutcome.json()) as { parked?: boolean }).parked).toBe(true);
  });

  test('explicit owner stop on a disposed session closes preserved parked ask_user cards', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    s.ctx.oarQuestionParkMs = 40;
    const { mToken, sessionId } = setupWorker(s, 'stop-disposed-parked');

    await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-stop-disposed-1',
        questions: [{ header: '选择', question: '选 A 还是 B？', options: [{ label: 'A' }] }],
      }),
    });
    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'warm_idle' }),
    });
    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'disposed' }),
    });

    const stopRes = await s.app.request(`/api/oar/sessions/${sessionId}/stop`, {
      method: 'POST',
      headers: authHeaders(OWNER_TOKEN),
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(200);
    const closedCard = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessageTable)
        .where(eq(chiefMessageTable.id, 'req-stop-disposed-1'))
        .get()?.content,
    );
    expect(closedCard?.status).toBe('cancelled');
  });

  test('explicit owner stop on a completed session closes preserved parked ask_user cards', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    s.ctx.oarQuestionParkMs = 40;
    const { mToken, sessionId } = setupWorker(s, 'stop-completed-parked');

    await s.app.request('/api/machine/oar/questions', {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        requestId: 'req-stop-completed-1',
        questions: [{ header: '选择', question: '选 A 还是 B？', options: [{ label: 'A' }] }],
      }),
    });
    await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });

    const stopRes = await s.app.request(`/api/oar/sessions/${sessionId}/stop`, {
      method: 'POST',
      headers: authHeaders(OWNER_TOKEN),
      body: JSON.stringify({}),
    });
    expect(stopRes.status).toBe(200);
    const closedCard = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessageTable)
        .where(eq(chiefMessageTable.id, 'req-stop-completed-1'))
        .get()?.content,
    );
    expect(closedCard?.status).toBe('cancelled');
  });

  test('unwatched worker completing with NEEDS_OWNER routes lifecycle notification as build_review', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    onTestFinished(() => s.dispose());
    const machineId = insertMachine(s, { name: 'runner-unwatched-needs-owner' });
    const mToken = `machine-token-${machineId}`;
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(mToken) })
      .where(eq(machineTable.id, machineId))
      .run();
    const projectId = newUuidv7();
    s.db
      .insert(projectTable)
      .values({ id: projectId, name: 'proj-unwatched-needs-owner', teamId: s.team.id })
      .run();
    const now = nowMs();
    const sessionId = newRecordId();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        projectId,
        kind: 'worker',
        runtime: 'antigravity',
        machineId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const todoId = newRecordId();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'unwatched-needs-owner',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: sessionId,
      })
      .run();

    await oarStreamStoreOf(s.ctx).append({
      sessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now + 1,
          kind: 'assistant',
          payload: { text: '方案对比完成。\nNEEDS_OWNER: 请决定采用方案 A 还是方案 B' },
        },
      ],
    });

    const completeRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/status`, {
      method: 'POST',
      headers: authHeaders(mToken),
      body: JSON.stringify({ sessionId, runEpoch: 1, status: 'completed' }),
    });
    expect(completeRes.status).toBe(200);
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase).toBe(
      'needs_input',
    );
    const notifTypes = s.db
      .select()
      .from(notificationTable)
      .where(eq(notificationTable.entityId, todoId))
      .all()
      .map((n) => n.type);
    expect(notifTypes).toContain('build_review');
    expect(notifTypes).not.toContain('todo_done');
  });
});
