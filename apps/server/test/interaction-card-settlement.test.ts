import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import {
  build,
  chiefMessage,
  externalEffect,
  imConnection,
  session,
  todo,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { newRecordId, nowMs } from '../src/lib/ids.js';
import { createLocalApiApp } from '../src/routes/local-api.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  askQuestionContentOf,
  hasPendingTaskCard,
  pendingTaskCardIds,
} from '../src/services/coordinator/coordinator-question-store.js';
import { settleInteractionCard } from '../src/services/coordinator/interaction-card-settlement.js';
import { createImCardHandler } from '../src/services/im/cards.js';
import type { ImInboundAction, ImLiveSession } from '../src/services/im/types.js';
import {
  forwardOarApproval,
  forwardOarQuestion,
} from '../src/services/oar/oar-control-plane-hooks.js';
import { ownershipOf } from '../src/services/system/owner-state.js';
import { sweepFailedRetries } from '../src/services/tasks/needs-you.js';
import { automaticRetryOwed } from '../src/services/tasks/retry-policy.js';
import { applyTodoArchiveCleanupInTx } from '../src/services/tasks/todo-archive-cleanup.js';
import { setTodoPhase } from '../src/services/tasks/todos.js';
import { bootServer } from './helpers.js';

function seedWorkerWithTodo(
  s: ReturnType<typeof bootServer>,
  opts: {
    sessionStatus: 'waiting_approval' | 'waiting_question' | 'active' | 'completed';
    todoPhase?: 'building' | 'failed' | 'needs_input';
  },
) {
  const sessionId = `sess-${newRecordId()}`;
  const todoId = `todo-${newRecordId()}`;
  const now = nowMs();
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      projectId: null,
      title: 'Test OAR task',
      spec: 'Verify settlement',
      phase: opts.todoPhase ?? 'building',
      phaseAt: now - 120_000,
      seqNum: Math.floor(Math.random() * 100_000) + 10,
      latestBuildId: sessionId,
    })
    .run();
  s.db
    .insert(build)
    .values({
      id: sessionId,
      todoId,
      withPlan: false,
      prevPhase: 'todo',
      triggerSource: 'user',
      retryAttempt: 0,
      retryClass: 'transient',
      errorMessage: 'transient network error',
      createdAt: now - 120_000,
    })
    .run();
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      status: opts.sessionStatus,
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      createdAt: now - 120_000,
      updatedAt: now - 120_000,
    })
    .run();
  return { sessionId, todoId };
}

function seedImCardDelivery(s: ReturnType<typeof bootServer>, connId: string, requestId: string) {
  const now = nowMs();
  s.db
    .insert(imConnection)
    .values({
      id: connId,
      teamId: s.team.id,
      userId: s.user.id,
      platform: 'slack',
      accountLabel: 'Test Slack',
      secretCipher: 'enc',
      status: 'ready',
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoNothing()
    .run();
  const connRow = s.db.select().from(imConnection).where(eq(imConnection.id, connId)).get()!;
  s.db
    .insert(externalEffect)
    .values({
      id: `im-send-${newRecordId()}`,
      teamId: s.team.id,
      scopeKind: 'imConnection',
      scopeId: connId,
      kind: 'im-send',
      dedupeKey: `card:${connId}:${requestId}`,
      payload: { connId, chatKey: 'chat-1', requestId },
      state: 'delivered',
      attempts: 1,
      dueAt: now,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return connRow;
}

describe('settleInteractionCard and unified chiefMessage pending task cards (#8185)', () => {
  test('IM settles an OAR approval card and resumes the worker session identically to Desktop', async () => {
    const s = bootServer();
    const { sessionId } = seedWorkerWithTodo(s, { sessionStatus: 'waiting_approval' });
    const forwarded = forwardOarApproval(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId,
        record: { requestId: 'appr-im-1', text: 'Run git push?', command: 'git push' },
      },
    );
    const connId = 'im-conn-appr';
    const connRow = seedImCardDelivery(s, connId, forwarded.cardId);
    const settledSummaries: string[] = [];
    const syncOarApproval = vi.fn();
    const live = new Map<string, ImLiveSession>([
      [
        connId,
        {
          stop: async () => {},
          send: async () => ({ messageId: 'm1' }),
          settleCard: async (_ref: unknown, summary: string) => {
            settledSummaries.push(summary);
          },
        } as unknown as ImLiveSession,
      ],
    ]);
    const handleCard = createImCardHandler({
      deps: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        user: s.user,
        reposDir: s.ctx.reposDir,
        oarWorkers: () => oarWorkerDispatchOf(s.ctx),
        syncOarApproval,
      },
      imLocale: () => 'en',
      live,
      enqueueSend: () => {},
      attachOrigin: () => {},
      hasOwnerAccess: () => true,
    });
    const action: ImInboundAction = {
      chat: { key: 'chat-1', kind: 'direct', title: null },
      sender: { id: 'owner-1', name: 'Owner' },
      messageId: 'msg-1',
      value: `imcb:${forwarded.cardId}:0`,
      cardMessage: { chatKey: 'chat-1', messageRef: 'card-msg-1' },
    };

    handleCard(connId, connRow, action);
    await vi.waitFor(() => {
      const row = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, forwarded.cardId))
        .get();
      expect(askQuestionContentOf(row?.content)?.status).toBe('answered');
    });

    const sessRow = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(sessRow?.status).toBe('active');
    expect(syncOarApproval).toHaveBeenCalledTimes(1);
    expect(syncOarApproval.mock.calls[0]?.[0]).toMatchObject({
      sessionId,
      approvalRequestId: 'appr-im-1',
      approved: true,
      decision: 'allow-once',
    });
    await vi.waitFor(() => {
      expect(settledSummaries).toHaveLength(1);
    });
  });

  test('IM settles an OAR question card and resumes waiting_question worker session', async () => {
    const s = bootServer();
    const { sessionId } = seedWorkerWithTodo(s, { sessionStatus: 'waiting_question' });
    const forwarded = forwardOarQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId,
        record: {
          kind: 'question',
          requestId: 'q-im-1',
          questions: [
            {
              header: 'Deploy',
              question: 'Which environment?',
              options: [{ label: 'Staging' }, { label: 'Production' }],
            },
          ],
        },
      },
    );
    const connId = 'im-conn-q';
    const connRow = seedImCardDelivery(s, connId, forwarded.requestId);
    const settledSummaries: string[] = [];
    const live = new Map<string, ImLiveSession>([
      [
        connId,
        {
          stop: async () => {},
          send: async () => ({ messageId: 'm2' }),
          settleCard: async (_ref: unknown, summary: string) => {
            settledSummaries.push(summary);
          },
        } as unknown as ImLiveSession,
      ],
    ]);
    const handleCard = createImCardHandler({
      deps: {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        user: s.user,
        reposDir: s.ctx.reposDir,
        oarWorkers: () => oarWorkerDispatchOf(s.ctx),
      },
      imLocale: () => 'en',
      live,
      enqueueSend: () => {},
      attachOrigin: () => {},
      hasOwnerAccess: () => true,
    });
    const action: ImInboundAction = {
      chat: { key: 'chat-1', kind: 'direct', title: null },
      sender: { id: 'owner-1', name: 'Owner' },
      messageId: 'msg-2',
      value: `imcb:${forwarded.requestId}:0`,
      cardMessage: { chatKey: 'chat-1', messageRef: 'card-msg-2' },
    };

    handleCard(connId, connRow, action);
    await vi.waitFor(() => {
      const row = s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, forwarded.requestId))
        .get();
      expect(askQuestionContentOf(row?.content)?.status).toBe('answered');
    });

    const sessRow = s.db.select().from(session).where(eq(session.id, sessionId)).get();
    expect(sessRow?.status).toBe('active');
    await vi.waitFor(() => {
      expect(settledSummaries).toHaveLength(1);
    });
  });

  test('Local API settles OAR approval card via unified settleInteractionCard', async () => {
    const s = bootServer();
    const { sessionId: apprSessionId } = seedWorkerWithTodo(s, {
      sessionStatus: 'waiting_approval',
    });
    const appr = forwardOarApproval(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId: apprSessionId,
        record: { requestId: 'appr-local-1', text: 'Allow command?' },
      },
    );
    const localApp = createLocalApiApp(
      {
        db: s.db,
        hub: s.hub,
        machineHub: s.machineHub,
        convHub: s.convHub,
        secretBox: s.ctx.secretBox,
        user: s.user,
        team: s.team,
        reposDir: s.ctx.reposDir,
        attachmentsDir: s.ctx.attachmentsDir,
        oarWorkers: () => oarWorkerDispatchOf(s.ctx),
      },
      { port: () => 4321, token: () => 'local-secret' },
    );
    const res = await localApp.request(`/v1/questions/${appr.cardId}/answer`, {
      method: 'POST',
      headers: {
        host: '127.0.0.1:4321',
        authorization: 'Bearer local-secret',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        answers: [
          { header: 'Sensitive approval', choices: [appr.content.questions[0]!.options[0]!.label] },
        ],
      }),
    });
    expect(res.status).toBe(200);
    expect(s.db.select().from(session).where(eq(session.id, apprSessionId)).get()?.status).toBe(
      'active',
    );
  });

  test('concurrent double-settlement succeeds once and rejects the loser with 409', async () => {
    const s = bootServer();
    const { sessionId } = seedWorkerWithTodo(s, { sessionStatus: 'waiting_approval' });
    const appr = forwardOarApproval(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId,
        record: { requestId: 'appr-race-1', text: 'Deploy now?' },
      },
    );
    const syncOarApproval = vi.fn();
    const deps = {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      user: s.user,
      reposDir: s.ctx.reposDir,
      oarWorkers: () => oarWorkerDispatchOf(s.ctx),
      syncOarApproval,
    };
    const input = {
      kind: 'question' as const,
      action: 'answer' as const,
      teamId: s.team.id,
      threadId: appr.threadId,
      requestId: appr.cardId,
      answers: [
        {
          header: 'Sensitive approval',
          choices: [appr.content.questions[0]!.options[0]!.label],
        },
      ],
    };

    const results = await Promise.allSettled([
      settleInteractionCard(deps, input),
      settleInteractionCard(deps, input),
    ]);
    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(HttpError);
    expect((rejected[0]?.reason as HttpError | undefined)?.status).toBe(409);
    expect(syncOarApproval).toHaveBeenCalledTimes(1);
  });

  test('settling a cancelled/superseded card fails with 409 without mutating live session status', async () => {
    const s = bootServer();
    const { sessionId } = seedWorkerWithTodo(s, { sessionStatus: 'waiting_question' });
    const q = forwardOarQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId,
        record: {
          kind: 'question',
          requestId: 'q-stale-1',
          questions: [{ header: 'Scope', question: 'Continue?', options: [{ label: 'Yes' }] }],
        },
      },
    );
    s.db
      .update(chiefMessage)
      .set({
        content: JSON.stringify({
          ...q.content,
          status: 'cancelled',
          cancelKind: 'replaced',
          cancelReason: 'superseded',
        }),
      })
      .where(eq(chiefMessage.id, q.requestId))
      .run();

    await expect(
      settleInteractionCard(
        {
          db: s.db,
          hub: s.hub,
          machineHub: s.machineHub,
          convHub: s.convHub,
          user: s.user,
          reposDir: s.ctx.reposDir,
          oarWorkers: () => oarWorkerDispatchOf(s.ctx),
        },
        {
          kind: 'question',
          action: 'answer',
          teamId: s.team.id,
          threadId: q.threadId,
          requestId: q.requestId,
          answers: [{ header: 'Scope', choices: ['Yes'] }],
        },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(s.db.select().from(session).where(eq(session.id, sessionId)).get()?.status).toBe(
      'waiting_question',
    );
  });

  test('hasPendingTaskCard and guards read chiefMessage SSOT and archive/close leaves zero pending cards', async () => {
    const s = bootServer();
    const { sessionId, todoId } = seedWorkerWithTodo(s, {
      sessionStatus: 'completed',
      todoPhase: 'failed',
    });
    const buildRow = s.db.select().from(build).where(eq(build.id, sessionId)).get()!;
    const todoRow = s.db.select().from(todo).where(eq(todo.id, todoId)).get()!;

    expect(hasPendingTaskCard(s.db, sessionId)).toBe(false);
    expect(automaticRetryOwed(s.db, buildRow)).toBe(true);

    const q = forwardOarQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId,
        record: {
          kind: 'question',
          requestId: 'q-guard-1',
          questions: [{ header: 'Check', question: 'Need input?', options: [{ label: 'Yes' }] }],
        },
      },
    );

    expect(hasPendingTaskCard(s.db, sessionId)).toBe(true);
    expect(pendingTaskCardIds(s.db, sessionId)).toEqual([q.requestId]);
    expect(automaticRetryOwed(s.db, buildRow)).toBe(false);
    expect(ownershipOf(s.db, todoRow)).toMatchObject({ owner: 'owner', reason: 'question' });

    await sweepFailedRetries({
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      user: s.user,
      reposDir: s.ctx.reposDir,
    });
    expect(s.db.select().from(todo).where(eq(todo.id, todoId)).get()?.phase).toBe('failed');

    applyTodoArchiveCleanupInTx(
      { db: s.db, hub: s.hub, convHub: s.convHub },
      { id: todoId, teamId: s.team.id, latestBuildId: sessionId },
      nowMs(),
    );
    expect(hasPendingTaskCard(s.db, sessionId)).toBe(false);

    const { sessionId: sessionId2, todoId: todoId2 } = seedWorkerWithTodo(s, {
      sessionStatus: 'waiting_question',
      todoPhase: 'needs_input',
    });
    forwardOarQuestion(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user },
      {
        teamId: s.team.id,
        sessionId: sessionId2,
        record: {
          kind: 'question',
          requestId: 'q-close-1',
          questions: [{ header: 'Close', question: 'Confirm?', options: [{ label: 'No' }] }],
        },
      },
    );
    expect(hasPendingTaskCard(s.db, sessionId2)).toBe(true);
    setTodoPhase(
      { db: s.db, hub: s.hub, convHub: s.convHub, machineHub: s.machineHub, user: s.user },
      todoId2,
      'closed',
    );
    expect(hasPendingTaskCard(s.db, sessionId2)).toBe(false);
  });
});
