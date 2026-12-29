import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, coordinatorInput } from '../src/db/schema.js';
import { proposeAction } from '../src/services/actions/proposal-store.js';
import { coordinatorTurnRow } from '../src/services/coordinator/coordinator-inputs.js';
import {
  ASK_CLOSED_BY_MESSAGE_REASON,
  ASK_PARKED_REASON,
  cancelPendingQuestions,
  closeQuestionsOwnerWrotePast,
} from '../src/services/coordinator/coordinator-question-store.js';
import {
  ASK_PARK_MS,
  createOrGetQuestion,
  holdForQuestion,
} from '../src/services/coordinator/coordinator-questions.js';
import { finishCoordinatorTurn } from '../src/services/coordinator/coordinator-steps.js';
import { hasEarlierLiveChiefStep } from '../src/services/coordinator/coordinator-turns.js';
import { H, registerChiefHarness, toolDeps } from './chief-harness.js';
import { postProject, req } from './helpers.js';

registerChiefHarness();

type AskedQuestion = { header: string; question: string; options: { label: string }[] };

const QUESTIONS: AskedQuestion[] = [{ header: 'scope', question: 'Which pages?', options: [] }];
const CHOICE: AskedQuestion[] = [
  {
    header: 'scope',
    question: 'Which pages?',
    options: [{ label: 'the board' }, { label: 'settings' }],
  },
];

async function askFromProjectTurn(projectId: string, ageMs: number, questions = QUESTIONS) {
  const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
    content: 'plan it',
    projectId,
  });
  expect(res.status).toBe(201);
  const stepId = ((await res.json()) as { message: { id: string } }).message.id;
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'consumed', entryId: '0', createdAt: Date.now() - ageMs - 1000 })
    .where(eq(coordinatorInput.id, stepId))
    .run();
  createOrGetQuestion(
    { db: H.s.db },
    { threadId: H.threadId, requestId: 'ask-q', questions, askedFor: [stepId] },
  );
  H.s.db
    .update(chiefMessage)
    .set({ projectId, createdAt: Date.now() - ageMs - 1 })
    .where(eq(chiefMessage.id, 'ask-q'))
    .run();
  H.s.db
    .update(chiefMessage)
    .set({ createdAt: Date.now() - ageMs - 1000 })
    .where(eq(chiefMessage.id, stepId))
    .run();
  return stepId;
}

function finishTurn(stepId: string) {
  H.s.db
    .update(coordinatorInput)
    .set({ state: 'released', entryId: null })
    .where(eq(coordinatorInput.id, stepId))
    .run();
  cancelPendingQuestions({ db: H.s.db }, H.threadId, 'the turn ended');
  H.s.db.update(chiefThread).set({ activeRun: null }).where(eq(chiefThread.id, H.threadId)).run();
}

function questionRow() {
  const row = H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-q')).get();
  return {
    projectId: row?.projectId ?? null,
    content: JSON.parse(row?.content as string) as {
      status: string;
      parkedAt?: number;
      cancelKind?: string;
      cancelReason?: string;
      answers?: { header: string; text?: string; choices?: string[] }[] | null;
    },
  };
}

function chiefSteps() {
  return H.s.db
    .select()
    .from(coordinatorInput)
    .where(eq(coordinatorInput.threadId, H.threadId))
    .all()
    .map((input) => ({
      id: input.id,
      buildId: input.threadId,
      status: input.state === 'consumed' ? ('claimed' as const) : ('pending' as const),
      prompt: input.content,
      ownerMessageIds: input.ownerMessageIds,
    }));
}

async function answer() {
  return req(
    H.s.app,
    'POST',
    `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/ask-q/answer`,
    { answers: [{ header: 'scope', text: 'only the board' }] },
  );
}

describe('ask_user parks instead of holding the one Coordinator thread', () => {
  test('a question answered quickly stays in the turn and is not parked', async () => {
    await askFromProjectTurn(H.projectId, 0);
    const held = await holdForQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 },
    );
    expect(held).toBeNull();
    expect(questionRow().content.parkedAt).toBeUndefined();
  });

  test('past the park window the turn is told to end, and the question stays pending and tagged', async () => {
    await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1);
    const held = await holdForQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 },
    );
    expect(held?.status).toBe('cancelled');
    expect(held?.cancelReason).toBe(ASK_PARKED_REASON);
    const stored = questionRow();
    expect(stored.content.status).toBe('pending');
    expect(typeof stored.content.parkedAt).toBe('number');
    expect(stored.projectId).toBe(H.projectId);
  });

  test('an answer given while the asking turn runs is cited by that turn', async () => {
    const asker = await askFromProjectTurn(H.projectId, 0);
    const res = await answer();
    expect(res.status).toBe(200);
    const running = chiefSteps().find((s) => s.id === asker)!;
    expect(running.ownerMessageIds).toEqual([asker, 'ask-q']);
  });

  test('a parked question survives the end of its turn and answers hours later start a new turn', async () => {
    const asker = await askFromProjectTurn(H.projectId, 31 * 60_000);
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 });
    finishTurn(asker);
    expect(questionRow().content.status).toBe('pending');
    const res = await answer();
    expect(res.status).toBe(200);
    expect(questionRow().content.status).toBe('answered');
    const resumed = chiefSteps().filter((s) => s.id !== asker);
    expect(resumed).toHaveLength(1);
    expect(resumed[0]?.status).toBe('pending');
    expect(resumed[0]?.prompt).toContain(`demo（id: ${H.projectId}）`);
    expect(resumed[0]?.prompt).toContain('Which pages?');
    expect(resumed[0]?.prompt).toContain('only the board');
    expect(resumed[0]?.ownerMessageIds).toEqual([asker, 'ask-q']);
  });

  test('while a question is parked another project turn runs and finishes', async () => {
    const asker = await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1);
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 });
    finishTurn(asker);
    const site = await postProject(H.s.app, 'cairn-site');
    const res = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'site intake',
      projectId: site,
    });
    const next = ((await res.json()) as { message: { id: string } }).message.id;
    const nextInput = H.s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.id, next))
      .get();
    if (!nextInput) throw new Error('turn missing');
    const thread = H.s.db.select().from(chiefThread).where(eq(chiefThread.id, H.threadId)).get()!;
    const row = coordinatorTurnRow(nextInput, thread, { status: 'pending' });
    expect(hasEarlierLiveChiefStep(H.s.db, row)).toBe(false);
    finishTurn(next);
    expect(
      H.s.db.select().from(coordinatorInput).where(eq(coordinatorInput.id, next)).get()?.state,
    ).toBe('released');
    expect(questionRow().content.status).toBe('pending');
  });

  test('an answer to a parked question of an archived project is refused and stays answerable', async () => {
    const asker = await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1);
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 });
    finishTurn(asker);
    await req(H.s.app, 'POST', `/api/projects/${H.projectId}/archive`);
    expect((await answer()).status).toBe(409);
    expect(questionRow().content.status).toBe('pending');
    expect(chiefSteps().map((s) => s.id)).toEqual([asker]);
    await req(H.s.app, 'POST', `/api/projects/${H.projectId}/unarchive`);
    expect((await answer()).status).toBe(200);
  });

  test('cancel removes a parked question and starts no turn', async () => {
    const asker = await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1);
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 });
    finishTurn(asker);
    const res = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/ask-q/cancel`,
      {},
    );
    expect(res.status).toBe(200);
    expect(questionRow().content.status).toBe('cancelled');
    expect(questionRow().content.cancelKind).toBe('skipped');
    expect(chiefSteps().map((s) => s.id)).toEqual([asker]);
    expect((await answer()).status).toBe(409);
  });

  for (const [when, ageMs] of [
    ['while its turn waits', 0],
    ['after it was parked', ASK_PARK_MS + 1],
  ] as const) {
    test(`an owner message that picks no option closes a choice card ${when} and tells the next turn`, async () => {
      await askFromProjectTurn(H.projectId, ageMs, CHOICE);
      const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
        content: 'meanwhile, check the deploy',
      });
      expect(sent.status).toBeLessThan(300);
      expect(questionRow().content.status).toBe('cancelled');
      expect(questionRow().content.cancelKind).toBe('superseded_by_message');
      expect(questionRow().content.cancelReason).toBe(ASK_CLOSED_BY_MESSAGE_REASON);
      const held = await holdForQuestion(
        { db: H.s.db },
        { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 },
      );
      expect(held?.cancelReason).toBe(ASK_CLOSED_BY_MESSAGE_REASON);
      const turn = chiefSteps().find((s) => s.prompt?.includes('meanwhile, check the deploy'));
      expect(turn?.prompt).toContain('"Which pages?"');
      expect(turn?.prompt).toContain('the card is closed');
      const late = await req(
        H.s.app,
        'POST',
        `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/ask-q/answer`,
        { answers: [{ header: 'scope', choices: ['the board'] }] },
      );
      expect(late.status).toBe(409);
    });
  }

  test('the one-time cleanup closes a card the owner already wrote past and keeps a card still unanswered', async () => {
    const asker = await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1, CHOICE);
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 });
    finishTurn(asker);
    expect(questionRow().content.status).toBe('pending');
    H.s.db
      .insert(chiefMessage)
      .values({
        id: 'owner-moved-on',
        threadId: H.threadId,
        role: 'user',
        content: 'never mind, ship it',
        projectId: H.projectId,
        origin: 'user',
        createdAt: Date.now(),
      })
      .run();
    createOrGetQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-fresh', questions: CHOICE, askedFor: [asker] },
    );
    H.s.db
      .update(chiefMessage)
      .set({ createdAt: Date.now() + 1000 })
      .where(eq(chiefMessage.id, 'ask-fresh'))
      .run();
    expect(closeQuestionsOwnerWrotePast(H.s.db)).toBe(1);
    expect(questionRow().content.status).toBe('cancelled');
    expect(questionRow().content.cancelKind).toBe('superseded_by_message');
    expect(questionRow().content.cancelReason).toBe(ASK_CLOSED_BY_MESSAGE_REASON);
    const fresh = H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-fresh')).get();
    expect(JSON.parse(fresh?.content as string).status).toBe('pending');
  });

  test("a message in another project leaves this project's card open", async () => {
    await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1, CHOICE);
    const other = await postProject(H.s.app, 'other-project');
    const sent = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'unrelated work',
      projectId: other,
    });
    expect(sent.status).toBeLessThan(300);
    const landed = H.s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.content, 'unrelated work'))
      .get();
    expect(landed?.threadId).toBe(H.threadId);
    expect(questionRow().content.status).toBe('pending');
  });

  for (const [when, ageMs] of [
    ['while its turn waits', 0],
    ['after it was parked', ASK_PARK_MS + 1],
  ] as const) {
    test(`the owner's next message answers a plain question ${when}`, async () => {
      await askFromProjectTurn(H.projectId, ageMs);
      if (ageMs > 0)
        await holdForQuestion(
          { db: H.s.db },
          { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 },
        );
      const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
        content: '  only the board  ',
      });
      expect(sent.status).toBeLessThan(300);
      expect(questionRow().content.status).toBe('answered');
      expect(questionRow().content.answers).toEqual([{ header: 'scope', text: 'only the board' }]);
    });
  }

  for (const [when, ageMs] of [
    ['while its turn waits', 0],
    ['after it was parked', ASK_PARK_MS + 1],
  ] as const) {
    test(`typing one option of a question card in the main composer answers it ${when}`, async () => {
      await askFromProjectTurn(H.projectId, ageMs, CHOICE);
      if (ageMs > 0)
        await holdForQuestion(
          { db: H.s.db },
          { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 },
        );
      const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
        content: ' Settings ',
      });
      expect(sent.status).toBeLessThan(300);
      expect(questionRow().content.status).toBe('answered');
      expect(questionRow().content.answers).toEqual([{ header: 'scope', choices: ['settings'] }]);
    });
  }

  test('a typed option that two open cards share answers neither and closes both', async () => {
    const asker = await askFromProjectTurn(H.projectId, 0, CHOICE);
    createOrGetQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-q2', questions: CHOICE, askedFor: [asker] },
    );
    const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
      content: 'settings',
    });
    expect(sent.status).toBeLessThan(300);
    expect(questionRow().content.status).toBe('cancelled');
    expect(questionRow().content.cancelKind).toBe('superseded_by_message');
    expect(questionRow().content.answers ?? null).toBeNull();
  });

  const type = (content: string) =>
    req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, { content });

  test('a typed option no longer answers a card once a later turn has started, and closes it', async () => {
    const asker = await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1, CHOICE);
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 });
    finishTurn(asker);
    H.s.db
      .insert(coordinatorInput)
      .values({
        id: 'later-wake',
        threadId: H.threadId,
        stepId: 'later-wake',
        kind: 'initial',
        state: 'consumed',
        entryId: '0',
        ownerMessageIds: [],
        content: 'later wake',
        createdAt: Date.now() - 1000,
      })
      .run();
    expect((await type('settings')).status).toBeLessThan(300);
    expect(questionRow().content.status).toBe('cancelled');
    expect(questionRow().content.cancelKind).toBe('superseded_by_message');
    expect(questionRow().content.cancelReason).toBe(ASK_CLOSED_BY_MESSAGE_REASON);
  });

  for (const [card, requestId, askedFor] of [
    ['an approval card', 'approval-p1', []],
    ['a proposal card', 'ask-proposal', ['action-proposal:p1']],
  ] as const) {
    test(`typing a choice of ${card} in the main composer never answers it`, async () => {
      const asker = await askFromProjectTurn(H.projectId, 0);
      createOrGetQuestion(
        { db: H.s.db },
        { threadId: H.threadId, requestId, questions: CHOICE, askedFor: [asker, ...askedFor] },
      );
      expect((await type('settings')).status).toBeLessThan(300);
      const row = H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get();
      expect(JSON.parse(row?.content as string).status).toBe('pending');
    });
  }

  async function seedParkedQuestionsAndApproval() {
    const asker = await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1, [
      { header: 'branches', question: 'Which branches should I delete?', options: [] },
    ]);
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 });
    const choiceAsker = await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1, CHOICE);
    H.s.db.delete(chiefMessage).where(eq(chiefMessage.id, 'ask-q')).run();
    const questions: [string, AskedQuestion[], string[]][] = [
      [
        'ask-plain',
        [{ header: 'branches', question: 'Which branches should I delete?', options: [] }],
        [asker],
      ],
      ['ask-choice', CHOICE, [choiceAsker]],
    ];
    for (const [requestId, qs, askedFor] of questions) {
      createOrGetQuestion(
        { db: H.s.db },
        { threadId: H.threadId, requestId, questions: qs, askedFor },
      );
      H.s.db
        .update(chiefMessage)
        .set({ createdAt: Date.now() - ASK_PARK_MS - 1 })
        .where(eq(chiefMessage.id, requestId))
        .run();
      await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId, holdMs: 0 });
    }
    const approval = proposeAction(H.s.db, {
      teamId: H.teamId,
      actionId: 'todo.delete',
      targetId: 't-1',
      input: { todoIds: ['t-1'], versions: { 't-1': 1 } },
      threadId: H.threadId,
      scopeProjectId: H.projectId,
      card: [
        {
          header: '审批',
          question: '删除 1 个任务：t-1。',
          options: [{ label: '批准执行' }, { label: '不执行' }],
        },
      ],
    });
    return { asker, choiceAsker, approval };
  }

  for (const mode of ['finishCoordinatorTurn', 'stopChiefTurn'] as const) {
    test(`stopping a turn via ${mode} cancels parked ordinary and plain questions while keeping approval cards`, async () => {
      const { asker, choiceAsker, approval } = await seedParkedQuestionsAndApproval();
      if (mode === 'finishCoordinatorTurn') {
        const input = H.s.db
          .select()
          .from(coordinatorInput)
          .where(eq(coordinatorInput.id, choiceAsker))
          .get()!;
        const thread = H.s.db
          .select()
          .from(chiefThread)
          .where(eq(chiefThread.id, H.threadId))
          .get()!;
        const stepRow = coordinatorTurnRow(input, thread, { status: 'claimed' });
        finishCoordinatorTurn({ ...toolDeps(), attachmentsDir: H.s.attachmentsDir }, stepRow, {
          status: 'stopped',
          sessionId: 'sess-1',
        });
      } else {
        H.s.db
          .update(coordinatorInput)
          .set({ state: 'released', entryId: null })
          .where(eq(coordinatorInput.id, asker))
          .run();
        H.s.db
          .update(coordinatorInput)
          .set({ state: 'pending', entryId: null })
          .where(eq(coordinatorInput.id, choiceAsker))
          .run();
        const stopRes = await req(
          H.s.app,
          'POST',
          `/api/teams/${H.teamId}/chief/threads/${H.threadId}/stop`,
          { messageId: choiceAsker },
        );
        expect(stopRes.status).toBe(200);
        expect(await stopRes.json()).toEqual({ delegated: false });
      }
      const plainAfterStop = JSON.parse(
        H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-plain')).get()!
          .content as string,
      ) as { status: string; cancelKind?: string; answers: unknown };
      const choiceAfterStop = JSON.parse(
        H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-choice')).get()!
          .content as string,
      ) as { status: string; cancelKind?: string };
      const approvalAfterStop = JSON.parse(
        H.s.db
          .select()
          .from(chiefMessage)
          .where(eq(chiefMessage.id, `approval-${approval.proposalId}`))
          .get()!.content as string,
      ) as { status: string };
      expect(plainAfterStop.status).toBe('cancelled');
      expect(plainAfterStop.cancelKind).toBe('turn_ended');
      expect(choiceAfterStop.status).toBe('cancelled');
      expect(choiceAfterStop.cancelKind).toBe('turn_ended');
      expect(approvalAfterStop.status).toBe('pending');
      const unrelated = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
        content: 'what time is it',
      });
      expect(unrelated.status).toBeLessThan(300);
      const plainAfterMessage = JSON.parse(
        H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-plain')).get()!
          .content as string,
      ) as { status: string; cancelKind?: string; answers: unknown };
      expect(plainAfterMessage.status).toBe('cancelled');
      expect(plainAfterMessage.cancelKind).toBe('turn_ended');
      expect(plainAfterMessage.answers).toBeNull();
    });
  }

  test('sending an unrelated message past a multi-question AskUser card closes it as superseded_by_message without answers, distinct from card answer', async () => {
    const multi: AskedQuestion[] = [
      {
        header: '环境',
        question: '先在哪套环境验证？',
        options: [{ label: '本地' }, { label: '预发布' }],
      },
      {
        header: '范围',
        question: '是否包含端到端测试？',
        options: [{ label: '包含' }, { label: '仅单测' }],
      },
    ];
    await askFromProjectTurn(H.projectId, ASK_PARK_MS + 1, multi);
    await holdForQuestion({ db: H.s.db }, { threadId: H.threadId, requestId: 'ask-q', holdMs: 0 });
    const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
      content: '顺便帮我查一下今天的构建日志',
    });
    expect(sent.status).toBeLessThan(300);
    const closed = questionRow().content;
    expect(closed.status).toBe('cancelled');
    expect(closed.answers).toBeNull();
    expect(closed.cancelKind).toBe('superseded_by_message');
    expect(closed.cancelReason).toBe(ASK_CLOSED_BY_MESSAGE_REASON);

    const asker = await askFromProjectTurn(H.projectId, 0, multi);
    createOrGetQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-direct', questions: multi, askedFor: [asker] },
    );
    const answeredRes = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/ask-direct/answer`,
      {
        answers: [
          { header: '环境', choices: ['本地'] },
          { header: '范围', choices: ['包含'] },
        ],
      },
    );
    expect(answeredRes.status).toBe(200);
    const answered = JSON.parse(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-direct')).get()!
        .content as string,
    ) as { status: string; cancelKind?: string; answers: unknown[] };
    expect(answered.status).toBe('answered');
    expect(answered.cancelKind).toBeUndefined();
    expect(answered.answers).toHaveLength(2);
  });

  test('sending a message with deferQuestions: true parks pending Coordinator cards without answering or closing them and survives restart sweep', async () => {
    const freeTextCard: AskedQuestion[] = [
      { header: '说明', question: '请补充目标域名？', options: [] },
    ];
    const multiChoiceCard: AskedQuestion[] = [
      {
        header: '环境',
        question: '先在哪套环境验证？',
        options: [{ label: '本地' }, { label: '预发布' }],
      },
      {
        header: '范围',
        question: '是否包含端到端测试？',
        options: [{ label: '包含' }, { label: '仅单测' }],
      },
    ];
    const askerA = await askFromProjectTurn(H.projectId, 0, freeTextCard);
    createOrGetQuestion(
      { db: H.s.db },
      {
        threadId: H.threadId,
        requestId: 'ask-defer-text',
        questions: freeTextCard,
        askedFor: [askerA],
      },
    );
    const askerB = await askFromProjectTurn(H.projectId, 0, multiChoiceCard);
    createOrGetQuestion(
      { db: H.s.db },
      {
        threadId: H.threadId,
        requestId: 'ask-defer-multi',
        questions: multiChoiceCard,
        askedFor: [askerB],
      },
    );

    const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
      content: '顺便派发一个新任务',
      deferQuestions: true,
    });
    expect(sent.status).toBeLessThan(300);

    const textRow = JSON.parse(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-defer-text')).get()!
        .content as string,
    ) as { status: string; answers: unknown; parkedAt?: number; deferredAt?: number };
    const multiRow = JSON.parse(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-defer-multi')).get()!
        .content as string,
    ) as { status: string; answers: unknown; parkedAt?: number; deferredAt?: number };
    expect(textRow.status).toBe('pending');
    expect(textRow.answers).toBeNull();
    expect(typeof textRow.parkedAt).toBe('number');
    expect(typeof textRow.deferredAt).toBe('number');
    expect(multiRow.status).toBe('pending');
    expect(multiRow.answers).toBeNull();
    expect(typeof multiRow.parkedAt).toBe('number');
    expect(typeof multiRow.deferredAt).toBe('number');

    expect(closeQuestionsOwnerWrotePast(H.s.db)).toBe(0);

    const answerLater = await req(
      H.s.app,
      'POST',
      `/api/teams/${H.teamId}/chief/threads/${H.threadId}/questions/ask-defer-text/answer`,
      { answers: [{ header: '说明', text: 'example.com' }] },
    );
    expect(answerLater.status).toBe(200);
    const textAfter = JSON.parse(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-defer-text')).get()!
        .content as string,
    ) as { status: string; answers: Array<{ header: string; text?: string }> };
    expect(textAfter.status).toBe('answered');
    expect(textAfter.answers).toEqual([{ header: '说明', text: 'example.com' }]);
  });

  test('sending a message without deferQuestions keeps legacy superseded_by_message behavior', async () => {
    const multi: AskedQuestion[] = [
      { header: '确认', question: '还要继续吗？', options: [{ label: '继续' }, { label: '暂停' }] },
    ];
    const asker = await askFromProjectTurn(H.projectId, 0, multi);
    createOrGetQuestion(
      { db: H.s.db },
      { threadId: H.threadId, requestId: 'ask-legacy-msg', questions: multi, askedFor: [asker] },
    );

    const sent = await req(H.s.app, 'POST', `/api/conversations/${H.threadId}/messages`, {
      content: '先看别的问题',
      deferQuestions: false,
    });
    expect(sent.status).toBeLessThan(300);

    const closed = JSON.parse(
      H.s.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-legacy-msg')).get()!
        .content as string,
    ) as { status: string; cancelKind?: string };
    expect(closed.status).toBe('cancelled');
    expect(closed.cancelKind).toBe('superseded_by_message');
  });
});
