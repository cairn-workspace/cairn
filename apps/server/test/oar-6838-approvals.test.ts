import { mapOarRawEvent, OarWorkerControl } from '@cairn/oar-runtime';
import {
  ASK_USER_QUESTION_KIND,
  approvalOption,
  askUserQuestionContentSchema,
  askUserQuestionSchema,
  machineOarWorkerControlActionSchema,
  oarApprovalAnswerResponseSchema,
  oarApprovalDecisionSchema,
  oarApprovalPayloadSchema,
  oarApprovalSettledPayloadSchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  chiefMessage,
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { sha256Hex } from '../src/lib/crypto.js';
import { svcOf } from '../src/routes/helpers.js';
import { syncApprovalSettlementToSession } from '../src/routes/oar-streams/approval-bridge.js';
import { resolvePendingWorkerControl } from '../src/routes/oar-streams/shared.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { settleOarApprovalCard } from '../src/runtime/coordinator/interaction-card-settlement.js';
import { oarApprovalCardId } from '../src/runtime/oar/oar-control-plane-hooks.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { bootServer, insertMachine } from './helpers.js';

describe('Issue #6838: Runtime approval choices and answering', () => {
  test('shared schemas validate approval payload, settled payload, decision, card todoId, and question command', () => {
    const payload = oarApprovalPayloadSchema.parse({
      requestId: 'ap-1',
      action: {
        title: 'Run migration',
        kind: 'execute',
        toolCallId: 'c9',
        toolName: 'bash',
        input: { command: 'pnpm db:migrate --target production' },
      },
      options: [
        { optionId: 'once', label: 'Allow once', kind: 'allow_once' },
        { optionId: 'no', label: 'Reject', kind: 'reject_once' },
      ],
    });
    expect(payload.options).toHaveLength(2);
    expect(
      oarApprovalSettledPayloadSchema.parse({
        stage: 'answered',
        requestId: 'ap-1',
        answerLabel: 'Allow once',
      }).stage,
    ).toBe('answered');
    expect(oarApprovalDecisionSchema.parse({ kind: 'option', optionId: 'once' }).kind).toBe(
      'option',
    );
    expect(oarApprovalDecisionSchema.parse({ kind: 'allow_once' }).kind).toBe('allow_once');
    expect(oarApprovalDecisionSchema.parse({ kind: 'reject', reason: 'nope' }).kind).toBe('reject');
    expect(oarApprovalDecisionSchema.parse({ kind: 'cancel' }).kind).toBe('cancel');
    expect(
      oarApprovalAnswerResponseSchema.parse({
        ok: true,
        requestId: 'ap-1',
        answerLabel: 'Allow once',
      }).ok,
    ).toBe(true);
    const q = askUserQuestionSchema.parse({
      header: 'Approval',
      question: 'Run migration?',
      command: 'pnpm db:migrate',
      options: [{ label: 'Approve', decision: 'allow-once' }],
    });
    expect(q.command).toBe('pnpm db:migrate');
    const card = askUserQuestionContentSchema.parse({
      kind: ASK_USER_QUESTION_KIND,
      requestId: 'card-1',
      status: 'pending',
      todoId: 'todo-1',
      questions: [q],
      answers: null,
    });
    expect(card.todoId).toBe('todo-1');
    expect(
      machineOarWorkerControlActionSchema.parse({
        action: 'answer_approval',
        requestId: 'ap-1',
        decision: { kind: 'option', optionId: 'once' },
      }).action,
    ).toBe('answer_approval');
  });

  test('stream-mapper enriches approval records via approvalOf and leaves optionless approvals unchanged', () => {
    const mapped = mapOarRawEvent({
      seq: 1,
      at: 1_700_000_000_000,
      sessionId: 'rt-1',
      agentPath: [],
      kind: 'request',
      id: 'ap-acp-1',
      direction: 'toApp',
      body: {
        kind: 'native',
        type: 'session/request_permission',
        native: {
          toolCall: {
            toolCallId: 'tc-1',
            title: 'Run shell command',
            kind: 'execute',
            rawInput: { command: 'rm -rf /tmp/demo' },
          },
          options: [
            { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
          ],
        },
      },
    } as never);
    const payload = mapped[0]?.payload as Record<string, unknown>;
    expect(mapped[0]?.kind).toBe('approval');
    expect((payload.action as Record<string, unknown>).title).toBe('Run shell command');
    expect(
      ((payload.action as Record<string, unknown>).input as Record<string, unknown>).command,
    ).toBe('rm -rf /tmp/demo');
    expect(payload.options).toEqual([
      { optionId: 'allow-once', label: 'Allow once', kind: 'allow_once' },
      { optionId: 'reject-once', label: 'Reject', kind: 'reject_once' },
    ]);

    const plainMapped = mapOarRawEvent({
      seq: 2,
      at: 1_700_000_000_001,
      sessionId: 'rt-1',
      agentPath: [],
      kind: 'request',
      id: 'ap-plain-1',
      direction: 'toApp',
      body: {
        kind: 'native',
        type: 'session/request_permission',
        native: { toolCall: { title: 'Plain approval' }, options: [] },
      },
    } as never);
    expect('options' in ((plainMapped[0]?.payload ?? {}) as Record<string, unknown>)).toBe(false);
  });

  test('OarWorkerControl.answerApproval delegates to session.answerApproval', async () => {
    const calls: Array<{ requestId: string; decision: unknown }> = [];
    const ctrl = new OarWorkerControl();
    ctrl.attach({
      id: 'rt-1',
      rawEvents: () => () => undefined,
      prompt: async () => ({ kind: 'accepted' }),
      deliver: async () => ({ landed: 'prompted', inputId: 'in-1', result: { kind: 'accepted' } }),
      answerApproval: async (requestId, decision) => {
        calls.push({ requestId, decision });
        return {
          kind: 'answered',
          requestId,
          seq: 2,
          response: {
            seq: 2,
            at: Date.now(),
            receivedAt: Date.now(),
            sessionId: 'rt-1',
            agentPath: [],
            kind: 'response',
            requestId,
            body: { kind: 'answered', native: {} },
          },
        };
      },
      abort: async () => ({ kind: 'accepted' }),
      dispose: async () => undefined,
    });
    const res = await ctrl.answerApproval('ap-1', { kind: 'option', optionId: 'once' });
    expect(res.kind).toBe('accepted');
    expect(calls).toEqual([{ requestId: 'ap-1', decision: { kind: 'option', optionId: 'once' } }]);
  });

  test('POST /api/oar/sessions/:id/approvals/:requestId settles stream + card and refuses stale/failed/duplicate with 409', async () => {
    const s = bootServer();
    ensureChief(s.ctx, s.team.id);
    const machineId = insertMachine(s, { name: 'approval-machine' });
    const machineToken = 'token-6838';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(machineToken) })
      .where(eq(machineTable.id, machineId))
      .run();
    const received: Array<
      Extract<
        Parameters<Parameters<typeof s.machineHub.subscribeMachine>[2]>[0],
        { type: 'oar.worker.control' }
      >
    > = [];
    let allowDelivery = true;
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      if (event.type === 'oar.worker.control') {
        received.push(event);
        resolvePendingWorkerControl({
          requestId: String(event.requestId),
          runEpoch: Number(event.runEpoch ?? 1),
          ok: allowDelivery,
          ...(allowDelivery ? {} : { error: 'runtime exited' }),
        });
      }
    });

    const sessionId = 'sess-6838-live';
    const projectId = 'proj-6838-1';
    const todoId = 'todo-6838-1';
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        runtimeSessionId: 'rt-6838',
        machineId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(projectTable)
      .values({
        id: projectId,
        teamId: s.team.id,
        name: 'Demo',
        githubRepo: 'a/demo',
        createdAt: now,
        updatedAt: now,
      } as typeof projectTable.$inferInsert)
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: todoId,
        teamId: s.team.id,
        projectId,
        title: 'Migrate prod schema',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: sessionId,
        createdAt: now,
        updatedAt: now,
      } as typeof todoTable.$inferInsert)
      .run();

    const appendRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: now,
            kind: 'approval',
            payload: {
              requestId: 'ap-1',
              action: {
                title: 'Run migration',
                kind: 'execute',
                toolName: 'bash',
                input: { command: 'pnpm db:migrate --target production' },
              },
              options: [
                { optionId: 'once', label: 'Allow once', kind: 'allow_once' },
                { optionId: 'no', label: 'Reject', kind: 'reject_once' },
              ],
            },
          },
        ],
      }),
    });
    if (appendRes.status !== 200) throw new Error(await appendRes.text());
    expect(appendRes.status).toBe(200);

    const waitingSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, sessionId))
      .get();
    expect(waitingSession?.status).toBe('waiting_approval');

    const cardId = oarApprovalCardId(sessionId, 'ap-1');
    const cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
    expect(cardRow).toBeDefined();
    const cardContent = JSON.parse(String(cardRow?.content)) as Record<string, unknown>;
    expect(cardContent.todoId).toBe(todoId);
    expect((cardContent.questions as Array<Record<string, unknown>>)[0]?.command).toBe(
      'pnpm db:migrate --target production',
    );

    const staleRes = await s.app.request(`/api/oar/sessions/${sessionId}/approvals/ap-stale`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'option', optionId: 'once' }),
    });
    expect(staleRes.status).toBe(409);

    allowDelivery = false;
    const failedRes = await s.app.request(`/api/oar/sessions/${sessionId}/approvals/ap-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'option', optionId: 'once' }),
    });
    expect(failedRes.status).toBe(409);

    allowDelivery = true;
    const okRes = await s.app.request(`/api/oar/sessions/${sessionId}/approvals/ap-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'option', optionId: 'once' }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, requestId: 'ap-1', answerLabel: 'Allow once' });
    expect(received.at(-1)?.payload).toEqual({
      action: 'answer_approval',
      requestId: 'ap-1',
      decision: { kind: 'option', optionId: 'once' },
    });

    const records = oarStreamStoreOf(s.ctx).readAll(sessionId);
    const settled = records.find(
      (r) =>
        r.kind === 'approval' &&
        (r.payload as Record<string, unknown>).stage === 'answered' &&
        (r.payload as Record<string, unknown>).requestId === 'ap-1',
    );
    expect(settled?.payload).toEqual({
      stage: 'answered',
      requestId: 'ap-1',
      answerLabel: 'Allow once',
    });

    const settledCard = JSON.parse(
      String(s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get()?.content),
    ) as Record<string, unknown>;
    expect(settledCard.status).toBe('answered');

    const nextFromRunner = () =>
      s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
        body: JSON.stringify({
          sessionId,
          runEpoch: 1,
          records: [{ oarSeq: 1, at: now + 1, kind: 'assistant', payload: { text: 'migrated' } }],
        }),
      });
    expect((await nextFromRunner()).status).toBe(200);
    expect(await (await nextFromRunner()).json()).toMatchObject({ accepted: 0, duplicates: 1 });
    expect(
      oarStreamStoreOf(s.ctx)
        .readAll(sessionId)
        .map((r) => [r.oarSeq, r.kind]),
    ).toEqual([
      [0, 'approval'],
      [1, 'approval'],
      [2, 'assistant'],
    ]);

    const dupRes = await s.app.request(`/api/oar/sessions/${sessionId}/approvals/ap-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'option', optionId: 'once' }),
    });
    expect(dupRes.status).toBe(409);
  });

  test('answering from the owner conversation settles the session stream and ended sessions return 409', async () => {
    const s = bootServer();
    ensureChief(s.ctx, s.team.id);
    const machineId = insertMachine(s, { name: 'approval-card-machine' });
    const machineToken = 'token-6838-card';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(machineToken) })
      .where(eq(machineTable.id, machineId))
      .run();
    const received: Array<
      Extract<
        Parameters<Parameters<typeof s.machineHub.subscribeMachine>[2]>[0],
        { type: 'oar.worker.control' }
      >
    > = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      if (event.type === 'oar.worker.control') {
        received.push(event);
        resolvePendingWorkerControl({
          requestId: String(event.requestId),
          runEpoch: Number(event.runEpoch ?? 1),
          ok: true,
        });
      }
    });

    const sessionId = 'sess-6838-card';
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        runtimeSessionId: 'rt-6838-card',
        machineId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const appendRes = await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${machineToken}` },
      body: JSON.stringify({
        sessionId,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: now,
            kind: 'approval',
            payload: {
              requestId: 'ap-card-1',
              action: {
                title: 'Delete temp files',
                kind: 'execute',
                input: { command: 'rm -rf /tmp/x' },
              },
              options: [
                { optionId: 'yes', label: 'Allow', kind: 'allow_once' },
                { optionId: 'no', label: 'Decline', kind: 'reject_once' },
              ],
            },
          },
        ],
      }),
    });
    expect(appendRes.status).toBe(200);

    const cardId = oarApprovalCardId(sessionId, 'ap-card-1');
    const cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
    expect(cardRow).toBeDefined();
    const cardContent = JSON.parse(String(cardRow?.content)) as {
      questions: Array<{ header: string; options: Array<{ label: string }> }>;
    };
    const refuseLabel = cardContent.questions[0]?.options[1]?.label ?? 'Decline';

    settleOarApprovalCard(
      {
        ...svcOf(s.ctx),
        reposDir: s.ctx.reposDir,
        ...(s.ctx.dataDir !== undefined ? { dataDir: s.ctx.dataDir } : {}),
        ...(s.ctx.logger !== undefined ? { logger: s.ctx.logger } : {}),
        oarWorkers: () => oarWorkerDispatchOf(s.ctx),
        syncOarApproval: (settled) => syncApprovalSettlementToSession(s.ctx, settled),
      },
      {
        threadId: cardRow!.threadId,
        requestId: cardId,
        sessionId,
        answers: [{ header: cardContent.questions[0]!.header, choices: [refuseLabel] }],
      },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(received.at(-1)?.payload).toEqual({
      action: 'answer_approval',
      requestId: 'ap-card-1',
      decision: { kind: 'option', optionId: 'no' },
    });
    const settled = oarStreamStoreOf(s.ctx)
      .readAll(sessionId)
      .find(
        (r) => r.kind === 'approval' && (r.payload as Record<string, unknown>).stage === 'answered',
      );
    expect(settled?.payload).toEqual({
      stage: 'answered',
      requestId: 'ap-card-1',
      answerLabel: refuseLabel,
    });

    s.db
      .update(sessionTable)
      .set({ status: 'completed' })
      .where(eq(sessionTable.id, sessionId))
      .run();
    const endedRes = await s.app.request(`/api/oar/sessions/${sessionId}/approvals/ap-card-1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'cancel' }),
    });
    expect(endedRes.status).toBe(409);
  });

  test('skips blocking approval card on same-batch app_answered and auto-settles cross-batch app_answered', async () => {
    const s = bootServer();
    ensureChief(s.ctx, s.team.id);
    const machineId = insertMachine(s, { name: 'auto-answered-machine' });
    const token = 'token-9479-auto';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, machineId))
      .run();
    const sessionId = 'sess-9479-auto';
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codebuddy',
        runtimeSessionId: 'rt-9479-auto',
        machineId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    const post = (records: unknown[]) =>
      s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ sessionId, runEpoch: 1, records }),
      });

    expect(
      (
        await post([
          {
            oarSeq: 0,
            at: now,
            kind: 'approval',
            payload: {
              requestId: 'ap-same',
              type: 'session/request_permission',
              action: { title: 'Bash', kind: 'execute', input: { command: 'git diff' } },
            },
          },
          {
            oarSeq: 1,
            at: now + 1,
            kind: 'lifecycle',
            payload: { event: 'app_answered', requestId: 'ap-same' },
          },
        ])
      ).status,
    ).toBe(200);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('active');
    expect(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, oarApprovalCardId(sessionId, 'ap-same')))
        .get(),
    ).toBeUndefined();

    expect(
      (
        await post([
          {
            oarSeq: 2,
            at: now + 2,
            kind: 'approval',
            payload: {
              requestId: 'ap-cross',
              type: 'session/request_permission',
              action: { title: 'Bash', kind: 'execute', input: { command: 'git status' } },
            },
          },
        ])
      ).status,
    ).toBe(200);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('waiting_approval');

    expect(
      (
        await post([
          {
            oarSeq: 3,
            at: now + 3,
            kind: 'lifecycle',
            payload: { event: 'app_answered', requestId: 'ap-cross' },
          },
        ])
      ).status,
    ).toBe(200);
    expect(
      s.db.select().from(sessionTable).where(eq(sessionTable.id, sessionId)).get()?.status,
    ).toBe('active');
    const crossSettled = oarStreamStoreOf(s.ctx)
      .readAll(sessionId)
      .find(
        (r) =>
          r.kind === 'approval' &&
          (r.payload as Record<string, unknown>).stage === 'answered' &&
          (r.payload as Record<string, unknown>).requestId === 'ap-cross',
      );
    expect(crossSettled).toBeDefined();
  });

  test('owner approval card prefers allow_always over allow_once when both options exist', async () => {
    const s = bootServer();
    ensureChief(s.ctx, s.team.id);
    const machineId = insertMachine(s, { name: 'prefer-always-machine' });
    const token = 'token-9479-always';
    s.db
      .update(machineTable)
      .set({ tokenHash: sha256Hex(token) })
      .where(eq(machineTable.id, machineId))
      .run();
    const received: Array<{ payload: unknown }> = [];
    s.machineHub.subscribeMachine(s.team.id, machineId, (event) => {
      if (event.type === 'oar.worker.control') {
        received.push(event);
        resolvePendingWorkerControl({
          requestId: String(event.requestId),
          runEpoch: Number(event.runEpoch ?? 1),
          ok: true,
        });
      }
    });
    const sessionId = 'sess-9479-always';
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codebuddy',
        runtimeSessionId: 'rt-9479-always',
        machineId,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    expect(
      (
        await s.app.request(`/api/machine/oar/sessions/${sessionId}/append`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
          body: JSON.stringify({
            sessionId,
            runEpoch: 1,
            records: [
              {
                oarSeq: 0,
                at: now,
                kind: 'approval',
                payload: {
                  requestId: 'ap-always',
                  type: 'session/request_permission',
                  action: { title: 'Bash', kind: 'execute', input: { command: 'git diff' } },
                  options: [
                    { optionId: 'once', label: 'Allow once', kind: 'allow_once' },
                    { optionId: 'always', label: 'Allow always', kind: 'allow_always' },
                    { optionId: 'no', label: 'Reject', kind: 'reject_once' },
                  ],
                },
              },
            ],
          }),
        })
      ).status,
    ).toBe(200);
    const cardId = oarApprovalCardId(sessionId, 'ap-always');
    const cardRow = s.db.select().from(chiefMessage).where(eq(chiefMessage.id, cardId)).get();
    expect(cardRow).toBeDefined();
    const approveLabel = approvalOption('en', 'approve').label;
    expect(
      (
        await s.app.request(
          `/api/teams/${s.team.id}/chief/threads/${cardRow!.threadId}/questions/${cardId}/answer`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              answers: [{ header: 'Sensitive approval', choices: [approveLabel] }],
            }),
          },
        )
      ).status,
    ).toBe(200);
    await vi.waitFor(() => {
      expect(received.at(-1)?.payload).toEqual({
        action: 'answer_approval',
        requestId: 'ap-always',
        decision: { kind: 'option', optionId: 'always' },
      });
    });
  });
});
