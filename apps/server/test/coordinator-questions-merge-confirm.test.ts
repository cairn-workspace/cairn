import type { AskUserQuestionContent } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, coordinatorInput, oarSessionFollowup, session } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { askQuestionContentOf } from '../src/runtime/coordinator/coordinator-question-store.js';
import { coordinatorThreadRow, ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { seedRoute } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';
import { board, CLEAN_A, HEAD } from './task-merge-harness.js';

const NEWER = 'd'.repeat(40);
const MERGE = '合并到主干并验收上线';

async function asked(opts: Parameters<typeof board>[0] & { park?: boolean } = {}) {
  const t = await board(opts);
  seedRoute(t.srv, 'coordinator', {
    id: 'agent_merge',
    provider: 'stub-gw',
    modelId: 'stub-model',
  });
  const chiefDeps = { db: t.srv.db, hub: t.srv.hub, user: t.srv.user };
  const threadId = coordinatorThreadRow(chiefDeps, ensureChief(chiefDeps, t.srv.team.id)).id;
  const QUESTION = { header: 'x', question: '要把计数框合并到 main 吗？', options: [] };
  const ask = (requestId: string, mergeSessionId = 'sess_box', questions = [QUESTION]) =>
    testCoordinatorMcpTool(t.srv, 'ask_user', {
      threadId,
      sessionId: 'coord-session-merge',
      askUserParkMs: opts.park === false ? 20_000 : 0,
    }).invoke({
      requestId,
      mergeSessionId,
      questions,
    });
  const card = (requestId = 'ask-merge') =>
    JSON.parse(
      t.srv.db.select().from(chiefMessage).where(eq(chiefMessage.id, requestId)).get()
        ?.content as string,
    ) as AskUserQuestionContent;
  const answer = (choice: string, requestId = 'ask-merge') =>
    t.srv.app.request(
      `/api/teams/${t.srv.team.id}/chief/threads/${threadId}/questions/${requestId}/answer`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: '合并确认', choices: [choice] }] }),
      },
    );
  const answerText = (text: string) =>
    t.srv.app.request(
      `/api/teams/${t.srv.team.id}/chief/threads/${threadId}/questions/ask-merge/answer`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ answers: [{ header: '合并确认', text }] }),
      },
    );
  const skip = () =>
    t.srv.app.request(
      `/api/teams/${t.srv.team.id}/chief/threads/${threadId}/questions/ask-merge/cancel`,
      { method: 'POST' },
    );
  const turns = () => t.srv.db.select().from(coordinatorInput).all().length;
  const commit = async (headSha: string) => {
    const store = oarStreamStoreOf(t.srv.ctx);
    const setStatus = (status: 'active' | 'completed') =>
      t.srv.db.update(session).set({ status }).where(eq(session.id, 'sess_box')).run();
    setStatus('active');
    await store.append({
      sessionId: 'sess_box',
      runEpoch: 1,
      records: [
        {
          oarSeq: 2,
          at: nowMs(),
          kind: 'tool',
          payload: {
            type: 'git_receipt',
            name: 'git_receipt',
            title: 'Git receipt',
            stage: 'ended',
            result: 'ok',
            output: {
              branch: 'cairn/task-sess_box',
              headSha,
              ahead: 2,
              files: ['src/board.tsx', 'src/theme.css'],
              pushed: true,
              reason: null,
            },
            text: 'Git receipt',
          },
        },
      ],
    });
    setStatus('completed');
  };
  const pendingCards = () =>
    t.srv.db
      .select()
      .from(chiefMessage)
      .all()
      .flatMap((row) => askQuestionContentOf(row.content) ?? [])
      .filter((content) => content.status === 'pending');
  return { ...t, ask, card, pendingCards, answer, answerText, skip, turns, commit };
}

describe('the merge confirmation card', () => {
  test('Cairn writes the options and names the branch, version and size', async () => {
    const t = await asked();
    expect(await t.ask('ask-merge')).toMatchObject({ parked: true });
    const [question] = t.card().questions;
    expect(question?.header).toBe('合并确认');
    expect(question?.options).toEqual([
      {
        label: MERGE,
        description: `合到 main · 版本 ${HEAD.slice(0, 7)} · 改了 1 个文件`,
        recommended: true,
      },
      { label: '仅提 PR 暂不合并' },
      { label: '暂不合并，继续修改', action: 'revise' },
    ]);
  });

  test('a local repository is not offered a pull request', async () => {
    const t = await asked({ repoKind: 'local' });
    await t.ask('ask-merge');
    expect(t.card().questions[0]?.options.map((o) => o.label)).toEqual([
      MERGE,
      '暂不合并，继续修改',
    ]);
  });

  test('confirming starts the merge at once, without a Coordinator turn in between', async () => {
    const t = await asked();
    await t.ask('ask-merge');
    const before = t.turns();
    const from = t.sent.length;
    expect((await t.answer(MERGE)).status).toBe(200);
    expect(t.task().ship).toMatchObject({ state: 'shipping', target: 'main' });
    await t.answerTestMerge(CLEAN_A, from, 'box');
    await expect.poll(() => t.frameAt(2)?.clientMessageId).toMatch(/^ship-/);
    expect(t.turns()).toBe(before);
    expect(t.card()).toMatchObject({ status: 'answered', merge: { headSha: HEAD } });
    expect(t.card().merge?.shipId).toMatch(/^ship_/);
  });

  test('a turn still holding the question is told the merge already started', async () => {
    const t = await asked({ park: false });
    const held = t.ask('ask-merge');
    await expect
      .poll(() =>
        t.srv.db.select().from(chiefMessage).where(eq(chiefMessage.id, 'ask-merge')).get(),
      )
      .toBeDefined();
    expect((await t.answer(MERGE)).status).toBe(200);
    expect(await held).toMatchObject({ status: 'answered', merge: 'started' });
  });

  test.each([
    ['the owner in their own words', '图标没有了，补回来，再真实测一遍'],
    ['the option to keep changing', '暂不合并，继续修改'],
    ['the option to only open a pull request', '仅提 PR 暂不合并'],
  ])('%s: the answer goes to the Worker and starts no Coordinator turn', async (_who, words) => {
    const t = await asked();
    await t.ask('ask-merge');
    const before = t.turns();
    const from = t.sent.length;
    expect((await t.answer(words)).status).toBe(200);
    expect(t.task()).toMatchObject({ phase: 'building' });
    expect(t.task().ship ?? null).toBeNull();
    expect(t.turns()).toBe(before);
    expect(t.card()).toMatchObject({ status: 'answered', answers: [{ choices: [words] }] });
    const followups = t.srv.db
      .select()
      .from(oarSessionFollowup)
      .where(eq(oarSessionFollowup.sessionId, 'sess_box'))
      .all();
    expect(followups).toHaveLength(1);
    expect(followups[0]?.text).toContain(words);
    expect(t.sent.length).toBeGreaterThan(from);
  });

  test('feedback written after the option keeps its words on the way to the Worker', async () => {
    const t = await asked();
    await t.ask('ask-merge');
    const before = t.turns();
    expect((await t.answerText('暂不合并，继续修改：数字再大一点')).status).toBe(200);
    expect(t.turns()).toBe(before);
    expect(t.srv.db.select().from(oarSessionFollowup).get()?.text).toContain('数字再大一点');
  });

  test('closing the card without an answer starts nobody', async () => {
    const t = await asked();
    await t.ask('ask-merge');
    const before = t.turns();
    const from = t.sent.length;
    expect((await t.skip()).status).toBe(200);
    expect(t.card().status).toBe('cancelled');
    expect([t.turns(), t.sent.length]).toEqual([before, from]);
  });

  test('feedback that cannot reach the worker leaves the card waiting', async () => {
    const t = await asked();
    await t.ask('ask-merge');
    // The computer it ran on was removed.
    t.srv.db.update(session).set({ machineId: null }).where(eq(session.id, 'sess_box')).run();
    const refused = await t.answerText('暂不合并，继续修改：数字再大一点');
    expect({ code: refused.status, card: t.card().status }).toEqual({ code: 409, card: 'pending' });
  });

  test('commits made after the question void the confirmation and the card asks again', async () => {
    const t = await asked();
    await t.ask('ask-merge');
    await t.commit(NEWER);
    const refused = await t.answer(MERGE);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('请再点一次');
    expect(t.task().ship ?? null).toBeNull();
    expect(t.card()).toMatchObject({ status: 'cancelled', cancelKind: 'replaced' });
    const [renewed] = t.pendingCards();
    expect(renewed).toMatchObject({ merge: { headSha: NEWER } });
    expect(renewed?.questions[0]?.options[0]?.description).toContain(
      '版本 ddddddd · 改了 2 个文件',
    );

    await t.answer(MERGE);
    expect(t.task().ship ?? null).toBeNull();

    const before = t.turns();
    expect((await t.answer(MERGE, renewed?.requestId)).status).toBe(200);
    expect(t.task().ship).toMatchObject({ state: 'shipping' });
    expect(t.turns()).toBe(before);
  });

  test('a task being changed again keeps its card until it finishes', async () => {
    const t = await asked();
    await t.ask('ask-merge');
    t.srv.db.update(session).set({ status: 'active' }).where(eq(session.id, 'sess_box')).run();
    const refused = await t.answer(MERGE);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain('改完再确认合并');
    expect(t.card().status).toBe('pending');
  });

  test('a newer question about the same task replaces the older card', async () => {
    const t = await asked();
    await t.ask('ask-merge');
    await t.ask('ask-merge-2');
    expect(t.card()).toMatchObject({ status: 'cancelled', cancelKind: 'replaced' });
    expect(t.card('ask-merge-2').status).toBe('pending');
  });

  test('a question about another task leaves this card waiting', async () => {
    const t = await asked();
    await t.seedTask('note', 2);
    await t.ask('ask-merge');
    await t.ask('ask-note', 'sess_note');
    expect(t.card().status).toBe('pending');
    expect(t.card('ask-note').status).toBe('pending');
  });

  test('a merge confirmation asks exactly one question', async () => {
    const t = await asked();
    const question = { header: 'x', question: '合并吗？', options: [] };
    await expect(
      Promise.resolve(t.ask('ask-merge', 'sess_box', [question, { ...question, header: 'y' }])),
    ).rejects.toThrow('exactly one question');
    expect(t.pendingCards()).toEqual([]);
  });
});
