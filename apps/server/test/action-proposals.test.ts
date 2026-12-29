import {
  type ActionEntry,
  connectorActionEntry,
  LEGACY_APPROVAL_LABELS,
  uiText,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import {
  actionJournal,
  actionProposal,
  actionSubscriber,
  actionWakeOutbox,
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  project as projectTable,
  team as teamTable,
  todo,
} from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  answerProposal,
  type Decision,
  dispatchActionWakes,
  proposalById,
  requiresPersonInAppAction,
  sweepExpiredActionProposals,
} from '../src/services/actions/action-proposals.js';
import { executeAction } from '../src/services/actions/action-registry.js';
import { endingText, proposeAction } from '../src/services/actions/proposal-store.js';
import {
  askQuestionContentOf,
  cancelQuestion,
} from '../src/services/coordinator/coordinator-question-store.js';
import { answerQuestion } from '../src/services/coordinator/coordinator-questions.js';
import { upsertChiefMessage } from '../src/services/coordinator/coordinator-store.js';
import { BROWSER_SECRET_AUTHORIZE_ACTION } from '../src/services/machines/browser-vault.js';
import { bootServer, req } from './helpers.js';
import { testCoordinatorMcpTool, testCoordinatorMcpTools } from './oar-coordinator-mcp-tools.js';

const APPROVE_CHOICE = LEGACY_APPROVAL_LABELS.approve;
const REFUSE_CHOICE = LEGACY_APPROVAL_LABELS.refuse;
const ALWAYS_CHOICE = LEGACY_APPROVAL_LABELS.always;
const SEND_CHOICE = LEGACY_APPROVAL_LABELS.send;
const DECLINE_SEND_CHOICE = LEGACY_APPROVAL_LABELS.declineSend;

const noted: ActionEntry = {
  id: 'project.delete',
  toolName: 'delete_project',
  inputSchema: z.object({ projectId: z.string().min(1), note: z.string().optional() }).strict(),
  outputSchema: z.object({ projectId: z.string(), deleted: z.literal(true) }).strict(),
  scope: 'project',
  class: 'confirm-once',
  standingGrant: false,
  inverse: null,
  surfaces: ['web', 'coordinator'],
  targetOf: (input) => (input as { projectId: string }).projectId,
};

function world() {
  const s = bootServer();
  s.db.insert(projectTable).values({ id: 'project-a', teamId: s.team.id, name: 'Alpha' }).run();
  s.db
    .insert(chief)
    .values({ id: 'chief-a', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  s.db
    .insert(chief)
    .values({ id: 'chief-b', userId: s.user.id, teamId: s.team.id, createdAt: 1 })
    .run();
  for (const [id, chiefId] of [
    ['thread-a', 'chief-a'],
    ['thread-b', 'chief-b'],
  ] as const) {
    s.db
      .insert(chiefThread)
      .values({
        id,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: id,
        createdAt: 1,
        updatedAt: 1,
        sessionId: id,
        sessionOpenedAt: 1,
      })
      .run();
  }
  return s;
}

function propose(
  s: ReturnType<typeof world>,
  threadId: string,
  scopeProjectId: string | null,
  note?: string,
) {
  return executeAction(
    { db: s.db, reposDir: s.reposDir },
    {
      id: 'project.delete',
      input: note === undefined ? { projectId: 'project-a' } : { projectId: 'project-a', note },
      actor: 'coordinator',
      surface: 'coordinator',
      teamId: s.team.id,
      threadId,
      scopeProjectId,
      ...(note === undefined ? {} : { registry: [noted] }),
    },
  );
}

function answerViaCard(
  s: ReturnType<typeof world>,
  proposalId: string,
  choice: string,
  threadId = 'thread-a',
) {
  return req(
    s.app,
    'POST',
    `/api/teams/${s.team.id}/chief/threads/${threadId}/questions/approval-${proposalId}/answer`,
    { answers: [{ header: '审批', choices: [choice] }] },
  );
}

describe('action proposals', () => {
  test('the live Coordinator MCP tools offer delete_project and a call still proposes instead of deleting', async () => {
    const s = world();
    const names = testCoordinatorMcpTools(s, { threadId: 'thread-a', projectId: 'project-a' }).map(
      (tool) => tool.name,
    );
    expect(names).toEqual(expect.arrayContaining(['archive_project', 'delete_project']));
    const proposed = (await testCoordinatorMcpTool(s, 'delete_project', {
      threadId: 'thread-a',
      projectId: 'project-a',
    }).invoke({ projectId: 'project-a' })) as { status: string; proposalId?: string };
    expect(proposed.status).toBe('pending');
    if (proposed.proposalId === undefined) throw new Error('expected a proposal id');
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('pending');
    expect(s.db.select().from(projectTable).get()?.id).toBe('project-a');
    s.dispose();
  });

  test('a delete_project proposal parks a card that names the project and never offers always', async () => {
    const s = world();
    const proposed = propose(s, 'thread-a', 'project-a');
    if (proposed.status !== 'pending') {
      expect.unreachable('expected a pending proposal');
      return;
    }
    const card = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposed.proposalId}`))
        .get()?.content,
    );
    const question = card?.questions[0];
    expect(question?.question).toContain('Alpha');
    expect(question?.question).toContain('无法恢复');
    expect(question?.options).toEqual([
      { label: uiText('zh', 'card.choice.approve'), decision: 'allow-once' },
      { label: uiText('zh', 'card.choice.refuse'), decision: 'refuse' },
    ]);
    const direct = await req(
      s.app,
      'POST',
      `/api/actions/proposals/${proposed.proposalId}/answer`,
      { decision: 'allow-once' },
    );
    expect(direct.status).toBe(409);
    s.dispose();
  });

  test('a delete_project proposal for a missing or foreign project writes nothing', () => {
    const s = world();
    s.db.insert(teamTable).values({ id: 'team-other', name: 'Other', createdAt: 0 }).run();
    s.db
      .insert(projectTable)
      .values({ id: 'project-other', teamId: 'team-other', name: 'Elsewhere' })
      .run();
    for (const projectId of ['missing', 'project-other']) {
      expect(() =>
        executeAction(
          { db: s.db, reposDir: s.reposDir },
          {
            id: 'project.delete',
            input: { projectId },
            actor: 'coordinator',
            surface: 'coordinator',
            teamId: s.team.id,
            threadId: 'thread-a',
          },
        ),
      ).toThrow(expect.objectContaining({ status: 404 }));
    }
    expect(s.db.select().from(actionProposal).all()).toEqual([]);
    s.dispose();
  });

  test('coordinator confirm-once without a thread writes nothing', () => {
    const s = world();
    expect(() =>
      executeAction(
        { db: s.db, reposDir: s.reposDir },
        {
          id: 'project.delete',
          input: { projectId: 'project-a' },
          actor: 'coordinator',
          surface: 'coordinator',
          teamId: s.team.id,
        },
      ),
    ).toThrow(HttpError);
    expect(s.db.select().from(actionProposal).all()).toEqual([]);
    s.dispose();
  });

  test('the same input returns one pending id and a second thread is a subscriber', () => {
    const s = world();
    const first = propose(s, 'thread-a', 'project-a');
    const second = propose(s, 'thread-b', null);
    expect(first).toMatchObject({ status: 'pending', created: true });
    expect(second).toEqual({ ...first, created: false });
    expect(s.db.select().from(actionSubscriber).all()).toHaveLength(2);
    s.dispose();
  });

  test('a repeat from the same thread replaces that subscriber scope', () => {
    const s = world();
    const first = propose(s, 'thread-a', 'project-a');
    const again = propose(s, 'thread-a', null);
    expect(again).toEqual({ ...first, created: false });
    expect(s.db.select().from(actionSubscriber).all()).toEqual([
      expect.objectContaining({ threadId: 'thread-a', scopeProjectId: null }),
    ]);
    s.db.update(actionProposal).set({ expiresAt: 1 }).run();
    sweepExpiredActionProposals(s.db, Date.now());
    expect(dispatchActionWakes(s).delivered).toBe(1);
    const wakes = s.db.select().from(coordinatorInput).all();
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.content).toContain('provenance=action-proposal:');
    s.dispose();
  });

  test('a different input supersedes the old proposal and wakes its subscribers', () => {
    const s = world();
    const first = propose(s, 'thread-a', 'project-a', 'old');
    const next = propose(s, 'thread-b', null, 'new');
    expect(next).not.toEqual(first);
    expect(proposalById(s.db, (first as { proposalId: string }).proposalId)?.status).toBe(
      'superseded',
    );
    expect(s.db.select().from(actionWakeOutbox).all()).toEqual([
      expect.objectContaining({ threadId: 'thread-a', outcome: 'superseded', state: 'pending' }),
    ]);
    s.dispose();
  });

  test('an answer that contains input writes nothing', async () => {
    const s = world();
    const proposed = propose(s, 'thread-a', null) as { proposalId: string };
    const response = await req(
      s.app,
      'POST',
      `/api/actions/proposals/${proposed.proposalId}/answer`,
      {
        decision: 'allow-once',
        input: { projectId: 'elsewhere' },
      },
    );
    expect(response.status).toBe(400);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('pending');
    expect(s.db.select().from(projectTable).get()?.id).toBe('project-a');
    s.dispose();
  });

  test('unknown, not pending, and expired answers do not run the handler', async () => {
    const s = world();
    expect(
      (await req(s.app, 'POST', '/api/actions/proposals/missing/answer', { decision: 'refuse' }))
        .status,
    ).toBe(409);
    const proposed = propose(s, 'thread-a', 'project-a') as { proposalId: string };
    s.db
      .update(actionProposal)
      .set({ expiresAt: 1 })
      .where(eq(actionProposal.id, proposed.proposalId))
      .run();
    const expired = await answerViaCard(s, proposed.proposalId, APPROVE_CHOICE);
    expect(expired.status).toBe(409);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('expired');
    expect(s.db.select().from(actionWakeOutbox).all()[0]?.outcome).toBe('expired');
    expect(s.db.select().from(projectTable).get()?.id).toBe('project-a');
    const again = await answerViaCard(s, proposed.proposalId, APPROVE_CHOICE);
    expect(again.status).toBe(409);
    s.dispose();
  });

  test('refuse wakes subscribers and does not delete the project', async () => {
    const s = world();
    const proposed = propose(s, 'thread-a', null) as { proposalId: string };
    const response = await answerViaCard(s, proposed.proposalId, REFUSE_CHOICE);
    expect(response.status).toBe(200);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('refused');
    expect(s.db.select().from(projectTable).get()?.id).toBe('project-a');
    expect(s.db.select().from(actionWakeOutbox).all()[0]?.outcome).toBe('refused');
    s.dispose();
  });

  test('allow once deletes and journals; a running project fails without a partial delete', async () => {
    const s = world();
    const proposed = propose(s, 'thread-a', 'project-a') as { proposalId: string };
    s.db
      .update(chiefThread)
      .set({ projectId: 'project-a', activeRun: { phase: 'chief' } })
      .where(eq(chiefThread.id, 'thread-a'))
      .run();
    const blocked = await answerViaCard(s, proposed.proposalId, APPROVE_CHOICE);
    expect(blocked.status).toBe(200);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('failed');
    expect(s.db.select().from(projectTable).get()?.id).toBe('project-a');
    expect(
      s.db
        .select()
        .from(actionJournal)
        .all()
        .map((row) => row.kind),
    ).toEqual(['error']);
    s.db
      .update(chiefThread)
      .set({ projectId: null, activeRun: null })
      .where(eq(chiefThread.id, 'thread-a'))
      .run();
    s.db.delete(actionProposal).where(eq(actionProposal.id, proposed.proposalId)).run();
    const again = propose(s, 'thread-b', null) as { proposalId: string };
    const allowed = await answerViaCard(s, again.proposalId, APPROVE_CHOICE, 'thread-b');
    expect(allowed.status).toBe(200);
    expect(proposalById(s.db, again.proposalId)?.status).toBe('executed');
    expect(s.db.select().from(projectTable).all()).toEqual([]);
    expect(
      s.db
        .select()
        .from(actionJournal)
        .all()
        .some((row) => row.kind === 'run'),
    ).toBe(true);
    s.dispose();
  });

  test('a failed executed transition rolls back the delete and keeps the proposal pending', async () => {
    const s = world();
    const proposed = propose(s, 'thread-a', 'project-a') as { proposalId: string };
    s.db.run(
      "CREATE TRIGGER reject_executed BEFORE UPDATE ON action_proposal WHEN NEW.status = 'executed' BEGIN SELECT RAISE(FAIL, 'proposal close unavailable'); END",
    );
    const answered = await answerViaCard(s, proposed.proposalId, APPROVE_CHOICE);
    expect(answered.status).toBe(500);
    expect(s.db.select().from(projectTable).get()?.id).toBe('project-a');
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('pending');
    expect(s.db.select().from(actionJournal).all()).toEqual([]);
    s.dispose();
  });

  test('always is refused and the proposal stays pending', async () => {
    const s = world();
    const proposed = propose(s, 'thread-a', null) as { proposalId: string };
    const response = await answerViaCard(s, proposed.proposalId, ALWAYS_CHOICE);
    expect(response.status).toBe(409);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('pending');
    expect(s.db.select().from(actionWakeOutbox).all()).toEqual([]);
    s.dispose();
  });

  test('the expiry sweep marks due proposals and wakes every subscriber', () => {
    const s = world();
    const proposed = propose(s, 'thread-a', 'project-a') as { proposalId: string };
    propose(s, 'thread-b', null);
    const published: { threadId: string; id: string }[] = [];
    const origPublish = s.convHub.publishMessage.bind(s.convHub);
    vi.spyOn(s.convHub, 'publishMessage').mockImplementation((threadId, msg) => {
      published.push({ threadId, id: msg.id });
      origPublish(threadId, msg);
    });
    expect(sweepExpiredActionProposals(s.db, Date.now(), s.convHub)).toBe(0);
    s.db.update(actionProposal).set({ expiresAt: 1 }).run();
    expect(sweepExpiredActionProposals(s.db, Date.now(), s.convHub)).toBe(1);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('expired');
    expect(s.db.select().from(actionWakeOutbox).all()).toHaveLength(2);
    expect(published).toEqual([{ threadId: 'thread-a', id: `approval-${proposed.proposalId}` }]);
    s.dispose();
  });

  test('the wake dispatcher delivers one wake per subscriber', () => {
    const s = world();
    propose(s, 'thread-a', 'project-a');
    propose(s, 'thread-b', null);
    s.db.update(actionProposal).set({ expiresAt: 1 }).run();
    sweepExpiredActionProposals(s.db, Date.now());
    const result = dispatchActionWakes(s);
    expect(result.delivered).toBe(2);
    const wakes = s.db.select().from(coordinatorInput).all();
    expect(wakes).toHaveLength(2);
    expect(wakes.every((row) => row.content.includes('provenance=action-proposal:'))).toBe(true);
    s.dispose();
  });
});

describe('todo deletion approval', () => {
  function taskWorld() {
    const s = world();
    for (const [id, seqNum] of [
      ['todo-1', 1],
      ['todo-2', 2],
    ] as const) {
      s.db
        .insert(todo)
        .values({
          id,
          teamId: s.team.id,
          projectId: 'project-a',
          title: `Task ${seqNum}`,
          phaseAt: 1,
          seqNum,
        })
        .run();
    }
    return s;
  }

  async function modelDeletes(s: ReturnType<typeof taskWorld>, todoIds: string[]) {
    return (await testCoordinatorMcpTool(s, 'delete_tasks', {
      threadId: 'thread-a',
      projectId: 'project-a',
      sessionId: 'coord-session-action-proposals',
    }).invoke({ todoIds })) as { status: string; proposalId: string };
  }

  const tasks = (s: ReturnType<typeof taskWorld>) =>
    s.db
      .select({ id: todo.id })
      .from(todo)
      .all()
      .map((row) => row.id)
      .sort();

  const card = (s: ReturnType<typeof taskWorld>, proposalId: string) =>
    askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposalId}`))
        .get()?.content,
    );

  const answer = (s: ReturnType<typeof taskWorld>, proposalId: string, choice: string) =>
    req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/chief/threads/thread-a/questions/approval-${proposalId}/answer`,
      { answers: [{ header: '审批', choices: [choice] }] },
    );

  test('the model calling delete_tasks deletes nothing and leaves a parked approval card', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1']);
    expect(proposed.status).toBe('pending');
    expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
    expect(card(s, proposed.proposalId)).toMatchObject({
      status: 'pending',
      askedFor: [`action-proposal:${proposed.proposalId}`],
    });
    expect(card(s, proposed.proposalId)?.parkedAt).toBeTypeOf('number');
    expect(card(s, proposed.proposalId)?.questions[0]?.question).toContain(
      '：「Task 1」（项目 Alpha',
    );
    s.dispose();
  });

  test('the same set in another order is the same proposal and card', async () => {
    const s = taskWorld();
    const first = await modelDeletes(s, ['todo-2', 'todo-1']);
    const again = await modelDeletes(s, ['todo-1', 'todo-2', 'todo-1']);
    expect(again.proposalId).toBe(first.proposalId);
    expect(s.db.select().from(actionProposal).all()).toHaveLength(1);
    s.dispose();
  });

  test.each(['不执行', '先别删，等我看看'])(
    'answering %s refuses and keeps the task',
    async (choice) => {
      const s = taskWorld();
      const proposed = await modelDeletes(s, ['todo-1']);
      expect((await answer(s, proposed.proposalId, choice)).status).toBe(200);
      expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
      expect(proposalById(s.db, proposed.proposalId)?.status).toBe('refused');
      s.dispose();
    },
  );

  test('cancelling the card refuses the proposal', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1']);
    const cancelled = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/chief/threads/thread-a/questions/approval-${proposed.proposalId}/cancel`,
      {},
    );
    expect(cancelled.status).toBe(200);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('refused');
    expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
    s.dispose();
  });

  test('no other path answers or forges the card', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1']);
    expect(() =>
      answerQuestion(s, {
        threadId: 'thread-a',
        requestId: `approval-${proposed.proposalId}`,
        answers: [{ header: '审批', choices: ['批准执行'] }],
      }),
    ).toThrow(expect.objectContaining({ status: 403 }));
    const direct = await req(
      s.app,
      'POST',
      `/api/actions/proposals/${proposed.proposalId}/answer`,
      {
        decision: 'allow-once',
      },
    );
    expect(direct.status).toBe(409);
    expect(card(s, proposed.proposalId)?.status).toBe('pending');
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('pending');
    expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
    s.dispose();
  });

  test('a machine transcript row cannot overwrite the card', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1']);
    const forged = {
      ...card(s, proposed.proposalId),
      questions: [{ header: '审批', question: '保留这些任务？', options: [{ label: '批准执行' }] }],
    };
    expect(() =>
      upsertChiefMessage(s.db, {
        id: `approval-${proposed.proposalId}`,
        threadId: 'thread-a',
        role: 'assistant',
        content: JSON.stringify(forged),
        createdAt: 2,
      }),
    ).toThrow(expect.objectContaining({ status: 403 }));
    expect(card(s, proposed.proposalId)?.questions[0]?.question).toContain('「Task 1」');
    s.dispose();
  });

  test('a card whose text no longer matches the proposal runs nothing', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1']);
    const altered = {
      ...card(s, proposed.proposalId),
      questions: [{ header: '审批', question: '保留这些任务？', options: [{ label: '批准执行' }] }],
    };
    s.db
      .update(chiefMessage)
      .set({ content: JSON.stringify(altered) })
      .where(eq(chiefMessage.id, `approval-${proposed.proposalId}`))
      .run();
    expect((await answer(s, proposed.proposalId, '批准执行')).status).toBe(409);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('pending');
    expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
    s.dispose();
  });

  test('without its card row the proposal cannot be answered anywhere', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1']);
    expect(() =>
      cancelQuestion(s, {
        threadId: 'thread-a',
        requestId: `approval-${proposed.proposalId}`,
        reason: 'x',
      }),
    ).toThrow(expect.objectContaining({ status: 403 }));
    s.db
      .delete(chiefMessage)
      .where(eq(chiefMessage.id, `approval-${proposed.proposalId}`))
      .run();
    const direct = await req(
      s.app,
      'POST',
      `/api/actions/proposals/${proposed.proposalId}/answer`,
      {
        decision: 'allow-once',
      },
    );
    expect(direct.status).toBe(409);
    expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
    s.dispose();
  });

  test('a task whose project was archived after the card fails the approval', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1']);
    s.db.update(projectTable).set({ archivedAt: 5 }).run();
    expect((await answer(s, proposed.proposalId, '批准执行')).status).toBe(200);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('failed');
    expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
    s.dispose();
  });

  test('a proposal whose card row is gone is replaced by a fresh card on the next call', async () => {
    const s = taskWorld();
    const first = await modelDeletes(s, ['todo-1']);
    s.db
      .delete(chiefMessage)
      .where(eq(chiefMessage.id, `approval-${first.proposalId}`))
      .run();
    const again = await modelDeletes(s, ['todo-1']);
    expect(again.proposalId).not.toBe(first.proposalId);
    expect(proposalById(s.db, first.proposalId)?.status).toBe('superseded');
    expect(card(s, again.proposalId)?.status).toBe('pending');
    s.dispose();
  });

  test('lookalike punctuation in a title cannot fake card entries', async () => {
    const s = taskWorld();
    s.db
      .update(todo)
      .set({ title: 'x｣﹙项目 Y，done﹚﹔＃１２｢保留♯3⸢k⸥⟮项目 Z⁏done⟯' })
      .where(eq(todo.id, 'todo-1'))
      .run();
    const proposed = await modelDeletes(s, ['todo-1']);
    expect(card(s, proposed.proposalId)?.questions[0]?.question).toContain(
      '「x 项目 Y,done 12 保留 3 k 项目 Z done」',
    );
    s.dispose();
  });

  test('task titles cannot fake card entries', async () => {
    const s = taskWorld();
    s.db
      .update(todo)
      .set({ title: 'x」（项目 Y，done）；#12「keep\nme' })
      .where(eq(todo.id, 'todo-1'))
      .run();
    const proposed = await modelDeletes(s, ['todo-1']);
    expect(card(s, proposed.proposalId)?.questions[0]?.question).toContain(
      '「x 项目 Y,done 12 keep me」',
    );
    s.dispose();
  });

  test('a task edited after the card was sent fails the approval without deleting', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1', 'todo-2']);
    s.db.update(todo).set({ title: 'Renamed', v: 2 }).where(eq(todo.id, 'todo-2')).run();
    expect((await answer(s, proposed.proposalId, '批准执行')).status).toBe(200);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('failed');
    expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
    s.dispose();
  });

  test('an expired card cannot be approved and is closed', async () => {
    const s = taskWorld();
    const proposed = await modelDeletes(s, ['todo-1']);
    s.db.update(actionProposal).set({ expiresAt: 1 }).run();
    expect((await answer(s, proposed.proposalId, '批准执行')).status).toBe(409);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('expired');
    expect(card(s, proposed.proposalId)?.status).toBe('cancelled');
    expect(tasks(s)).toEqual(['todo-1', 'todo-2']);
    s.dispose();
  });
});

describe('send and submit action classes', () => {
  const sendMessage: ActionEntry = {
    id: 'send.message',
    toolName: 'send_message',
    inputSchema: z.object({ to: z.string().min(1), body: z.string().min(1) }).strict(),
    outputSchema: z.object({ authorized: z.literal(true) }).strict(),
    scope: 'team',
    class: 'send',
    standingGrant: true,
    inverse: null,
    surfaces: ['coordinator'],
    targetOf: (input) => (input as { to: string }).to,
  };
  const submitForm: ActionEntry = {
    id: 'submit.form',
    toolName: 'submit_form',
    inputSchema: z.object({ host: z.string().min(1), formId: z.string().min(1) }).strict(),
    outputSchema: z.object({ authorized: z.literal(true) }).strict(),
    scope: 'team',
    class: 'submit',
    standingGrant: true,
    inverse: null,
    surfaces: ['coordinator'],
    targetOf: (input) => (input as { host: string }).host,
  };
  const registry = [sendMessage, submitForm];
  const sendInput = { to: 'mailto:ian@example.com', body: 'hello' };

  function call(
    s: ReturnType<typeof world>,
    entry: ActionEntry,
    input: unknown,
    untrustedTurn = true,
  ) {
    return executeAction(
      { db: s.db, reposDir: s.reposDir },
      {
        id: entry.id,
        input,
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId: 'thread-a',
        scopeProjectId: 'project-a',
        untrustedTurn,
        registry,
      },
    );
  }

  function answerDecision(s: ReturnType<typeof world>, proposalId: string, decision: Decision) {
    return answerProposal(
      { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user, registry },
      {
        proposalId,
        teamId: s.team.id,
        decision,
        decidedBy: s.user.id,
        viaCard: true,
        interactive: 'page',
      },
    );
  }

  const sendCard = (s: ReturnType<typeof world>, proposalId: string) =>
    askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposalId}`))
        .get()?.content,
    );

  test('a send-class action in an untrusted turn asks with a parked card and runs nothing', () => {
    const s = world();
    const proposed = call(s, sendMessage, sendInput);
    expect(proposed.status).toBe('pending');
    if (proposed.status !== 'pending') return;
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('pending');
    const questions = sendCard(s, proposed.proposalId)?.questions;
    expect(questions?.[0]?.question).toContain('对外发送');
    expect(questions?.[0]?.question).toContain('mailto:ian@example.com');
    expect(questions?.[0]?.options.map((o) => o.label)).toEqual([
      APPROVE_CHOICE,
      ALWAYS_CHOICE,
      REFUSE_CHOICE,
    ]);
    expect(s.db.select().from(actionJournal).all()).toEqual([]);
    s.dispose();
  });

  test('a submit-class action in an untrusted turn asks', () => {
    const s = world();
    const proposed = call(s, submitForm, { host: 'jobs.example.com', formId: 'apply' });
    expect(proposed.status).toBe('pending');
    s.dispose();
  });

  test('non-send actions keep their own class rule', () => {
    const s = world();
    const archived = executeAction(
      { db: s.db, reposDir: s.reposDir },
      {
        id: 'project.archive',
        input: { projectId: 'project-a' },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId: 'thread-a',
        scopeProjectId: 'project-a',
      },
    );
    expect(archived.status).toBe('executed');
    s.db.update(projectTable).set({ archivedAt: null }).run();
    const del = executeAction(
      { db: s.db, reposDir: s.reposDir },
      {
        id: 'project.delete',
        input: { projectId: 'project-a' },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId: 'thread-a',
        scopeProjectId: 'project-a',
      },
    );
    expect(del.status).toBe('pending');
    expect(s.db.select().from(projectTable).get()?.id).toBe('project-a');
    s.dispose();
  });

  test('an allow-once answer covers exactly one retry of the approved input', () => {
    const s = world();
    const proposed = call(s, sendMessage, sendInput) as { proposalId: string };
    expect(answerDecision(s, proposed.proposalId, 'allow-once')).toEqual({
      status: 'executed',
    });
    const covered = call(s, sendMessage, sendInput);
    expect(covered).toMatchObject({ status: 'executed' });
    const again = call(s, sendMessage, sendInput);
    expect(again.status).toBe('pending');
    expect(
      s.db
        .select()
        .from(actionJournal)
        .all()
        .map((row) => row.kind),
    ).toEqual(['run']);
    s.dispose();
  });

  test('a standing grant suppresses repeat asks for the target', () => {
    const s = world();
    const proposed = call(s, sendMessage, sendInput) as { proposalId: string };
    expect(answerDecision(s, proposed.proposalId, 'always')).toEqual({ status: 'executed' });
    expect(sendCard(s, proposed.proposalId)?.answers?.[0]?.choices).toEqual([ALWAYS_CHOICE]);
    expect(call(s, sendMessage, sendInput)).toMatchObject({ status: 'executed' });
    expect(call(s, sendMessage, { to: 'mailto:ian@example.com', body: 'different' })).toMatchObject(
      { status: 'executed' },
    );
    expect(s.db.select().from(actionProposal).all()).toHaveLength(1);
    expect(s.db.select().from(actionJournal).all()).toHaveLength(2);
    s.dispose();
  });

  test('a trusted turn runs send-class actions directly while submit-class actions still ask', () => {
    const s = world();
    expect(call(s, sendMessage, sendInput, false)).toMatchObject({ status: 'executed' });
    expect(call(s, submitForm, { host: 'jobs.example.com', formId: 'apply' }, false)).toMatchObject(
      { status: 'pending' },
    );
    expect(s.db.select().from(actionProposal).all()).toHaveLength(1);
    s.dispose();
  });
});

describe('outbound mail approval', () => {
  function parkMailSend(s: ReturnType<typeof world>) {
    return proposeAction(s.db, {
      teamId: s.team.id,
      actionId: 'connector.cairn-mail.send',
      targetId: 'cairn-mail#reply',
      input: { to: 'someone@example.com', subject: 'Re: hello', body: 'Got it.' },
      threadId: 'thread-a',
      scopeProjectId: null,
      card: [
        {
          header: '审批',
          question: '对外发送：cairn-mail send',
          options: [{ label: SEND_CHOICE }, { label: DECLINE_SEND_CHOICE }],
        },
      ],
    }).proposalId;
  }

  function answerMail(
    s: ReturnType<typeof world>,
    proposalId: string,
    choice: string,
    headers: Record<string, string> = {},
  ) {
    return s.app.request(
      `/api/teams/${s.team.id}/chief/threads/thread-a/questions/approval-${proposalId}/answer`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ answers: [{ header: '审批', choices: [choice] }] }),
      },
    );
  }

  test('a send answered by a request no Cairn page made stays pending and sends nothing', async () => {
    const s = world();
    const proposalId = parkMailSend(s);
    const res = await answerMail(s, proposalId, SEND_CHOICE);
    expect(res.status).toBe(403);
    expect(proposalById(s.db, proposalId)).toMatchObject({
      status: 'pending',
      decision: null,
      decidedBy: null,
    });
    expect(s.db.select().from(actionWakeOutbox).all()).toEqual([]);
    expect(
      askQuestionContentOf(
        s.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.id, `approval-${proposalId}`))
          .get()?.content,
      )?.status,
    ).toBe('pending');
    s.dispose();
  });

  test('the send button pressed in the Cairn window approves the send', async () => {
    const s = world();
    const proposalId = parkMailSend(s);
    const res = await answerMail(s, proposalId, SEND_CHOICE, { 'sec-fetch-site': 'same-origin' });
    expect(res.status).toBe(200);
    expect(proposalById(s.db, proposalId)).toMatchObject({
      status: 'executed',
      decision: 'allow-once',
      decidedBy: s.user.id,
    });
    s.dispose();
  });

  test('the send button from desktop apps/nsh carrying Origin without Sec-Fetch-Site approves the send', async () => {
    const s = world();
    const proposalId = parkMailSend(s);
    const res = await answerMail(s, proposalId, SEND_CHOICE, { origin: 'http://localhost' });
    expect(res.status).toBe(200);
    expect(proposalById(s.db, proposalId)).toMatchObject({
      status: 'executed',
      decision: 'allow-once',
      decidedBy: s.user.id,
    });
    s.dispose();
  });

  test('multi-param connector approval cards print Parameters heading once with no markdown > prefixes', () => {
    const s = world();
    const forkEntry = connectorActionEntry('github', 'fork_repository', undefined);
    const issueEntry = connectorActionEntry('github', 'issue_write', undefined);

    const forkZh = executeAction(
      { db: s.db, reposDir: s.reposDir, locale: 'zh' },
      {
        id: forkEntry.id,
        input: { owner: 'cairn-workspace', repo: 'cairn', organization: 'my-org' },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId: 'thread-a',
        untrustedTurn: true,
        registry: [forkEntry],
      },
    );
    expect(forkZh.status).toBe('pending');
    const forkQuestionZh = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${(forkZh as { proposalId: string }).proposalId}`))
        .get()?.content,
    )?.questions[0]?.question;
    expect(forkQuestionZh?.match(/参数：/g)).toHaveLength(1);
    expect(forkQuestionZh).toContain('owner：cairn-workspace');
    expect(forkQuestionZh).toContain('repo：cairn');
    expect(forkQuestionZh).toContain('organization：my-org');
    expect(forkQuestionZh).not.toMatch(/^> /m);

    const issueEn = executeAction(
      { db: s.db, reposDir: s.reposDir, locale: 'en' },
      {
        id: issueEntry.id,
        input: {
          method: 'create',
          owner: 'cairn-workspace',
          repo: 'cairn',
          title: 'Bug',
          body: 'Line 1\nLine 2',
        },
        actor: 'coordinator',
        surface: 'coordinator',
        teamId: s.team.id,
        threadId: 'thread-a',
        untrustedTurn: true,
        registry: [issueEntry],
      },
    );
    expect(issueEn.status).toBe('pending');
    const issueQuestionEn = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${(issueEn as { proposalId: string }).proposalId}`))
        .get()?.content,
    )?.questions[0]?.question;
    expect(issueQuestionEn?.match(/Parameters:/g)).toHaveLength(1);
    expect(issueQuestionEn).toContain('method: create');
    expect(issueQuestionEn).toContain('owner: cairn-workspace');
    expect(issueQuestionEn).toContain('repo: cairn');
    expect(issueQuestionEn).toContain('Line 1\n  Line 2');
    expect(issueQuestionEn).not.toMatch(/^> /m);
    s.dispose();
  });

  test('declining a send works from any caller', async () => {
    const s = world();
    const proposalId = parkMailSend(s);
    const res = await answerMail(s, proposalId, DECLINE_SEND_CHOICE);
    expect(res.status).toBe(200);
    expect(proposalById(s.db, proposalId)?.status).toBe('refused');
    const declinedCard = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposalId}`))
        .get()?.content,
    );
    expect(declinedCard?.answers?.[0]?.choices).toEqual([DECLINE_SEND_CHOICE]);
    expect(declinedCard?.cancelReason).toBe(endingText('zh', 'refused'));
    s.dispose();
  });

  test('proposeAction strips recommended flags from approval card options and keeps the card answerable', async () => {
    const s = world();
    const proposed = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: 'connector.cairn-mail.send',
      targetId: 'cairn-mail#rec',
      input: { to: 'someone@example.com', subject: 'Re: rec', body: 'Got it.' },
      threadId: 'thread-a',
      scopeProjectId: null,
      card: [
        {
          header: '审批',
          question: '对外发送：cairn-mail send',
          options: [{ label: SEND_CHOICE, recommended: true }, { label: DECLINE_SEND_CHOICE }],
        },
      ],
    });
    const stored = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposed.proposalId}`))
        .get()?.content,
    );
    expect(stored?.questions[0]?.options.some((opt) => opt.recommended === true)).toBe(false);
    const res = await answerMail(s, proposed.proposalId, SEND_CHOICE, {
      'sec-fetch-site': 'same-origin',
    });
    expect(res.status).toBe(200);
    expect(proposalById(s.db, proposed.proposalId)?.status).toBe('executed');
    const approvedCard = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposed.proposalId}`))
        .get()?.content,
    );
    expect(approvedCard?.answers?.[0]?.choices).toEqual([SEND_CHOICE]);
    expect(approvedCard?.cancelReason).toBe(endingText('zh', 'executed'));
    s.dispose();
  });

  test('a card stored before decision keys still answers from its Chinese label', async () => {
    const s = world();
    const proposalId = parkMailSend(s);
    const stored = askQuestionContentOf(
      s.db
        .select()
        .from(chiefMessage)
        .where(eq(chiefMessage.id, `approval-${proposalId}`))
        .get()?.content,
    );
    expect(stored?.questions[0]?.options.every((option) => option.decision === undefined)).toBe(
      true,
    );
    const res = await answerMail(s, proposalId, SEND_CHOICE, {
      'sec-fetch-site': 'same-origin',
    });
    expect(res.status).toBe(200);
    expect(proposalById(s.db, proposalId)?.status).toBe('executed');
    s.dispose();
  });

  test('requiresPersonInAppAction and entryOf distinguish external-class, connector, browser-secret, and local actions', () => {
    const externalEntry: ActionEntry = {
      ...noted,
      id: 'external.notify',
      toolName: 'external_notify',
      class: 'send',
    };
    const registry = [noted, externalEntry];

    expect(requiresPersonInAppAction(noted.id, registry)).toBe(false);
    expect(requiresPersonInAppAction(externalEntry.id, registry)).toBe(true);
    expect(requiresPersonInAppAction('unknown.local.action', registry)).toBe(false);
    expect(requiresPersonInAppAction('connector.cairn-mail.send', registry)).toBe(true);
    expect(requiresPersonInAppAction(BROWSER_SECRET_AUTHORIZE_ACTION, registry)).toBe(true);

    const s = world();
    const proposed = proposeAction(s.db, {
      teamId: s.team.id,
      actionId: externalEntry.id,
      targetId: 'project-a',
      input: { projectId: 'project-a' },
      threadId: 'thread-a',
      scopeProjectId: 'project-a',
      card: [
        {
          header: '审批',
          question: '对外发送通知',
          options: [
            { label: APPROVE_CHOICE, decision: 'allow-once' },
            { label: REFUSE_CHOICE, decision: 'refuse' },
          ],
        },
      ],
    });
    expect(() =>
      answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user, registry },
        {
          proposalId: proposed.proposalId,
          teamId: s.team.id,
          decision: 'allow-once',
          decidedBy: s.user.id,
          viaCard: true,
        },
      ),
    ).toThrow(expect.objectContaining({ status: 403 }));
    s.dispose();
  });

  test('approving project.delete publishes project.updated on the team stream', () => {
    const s = world();
    const frames: unknown[] = [];
    const unsub = s.hub.subscribe(s.team.id, {
      send: async (payload) => {
        frames.push(payload);
      },
    });
    try {
      const proposed = propose(s, 'thread-a', 'project-a');
      expect(proposed.status).toBe('pending');
      if (proposed.status !== 'pending') return;
      const answered = answerProposal(
        { db: s.db, reposDir: s.reposDir, hub: s.hub, user: s.user },
        {
          proposalId: proposed.proposalId,
          teamId: s.team.id,
          decision: 'allow-once',
          decidedBy: s.user.id,
          viaCard: true,
        },
      );
      expect(answered.status).toBe('executed');
      expect(frames).toContainEqual({ type: 'project.updated', projectId: 'project-a' });
    } finally {
      unsub();
      s.dispose();
    }
  });
});
