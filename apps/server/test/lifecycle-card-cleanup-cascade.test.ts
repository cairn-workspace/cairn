import {
  ASK_USER_QUESTION_KIND,
  type AskUserQuestionContent,
  OAR_QUESTION_SESSION_PREFIX,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, chiefThread, session, todo, todoRun } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  askQuestionContentOf,
  writeQuestion,
} from '../src/runtime/coordinator/coordinator-question-store.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { createAutonomousTodo, deleteTodo } from '../src/runtime/tasks/todos.js';
import { bootServer, postProject } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

function seedEndedSession(srv: ReturnType<typeof bootServer>, id: string, projectId: string) {
  const now = nowMs();
  srv.db
    .insert(session)
    .values({
      id,
      teamId: srv.team.id,
      projectId,
      kind: 'worker',
      runtime: 'opencode',
      status: 'completed',
      epochCursors: {},
      createdAt: now,
      updatedAt: now,
      closedAt: now,
    })
    .run();
}

function seedPendingCards(srv: ReturnType<typeof bootServer>, threadId: string, sessionId: string) {
  const now = nowMs();
  const questionReqId = `q-${sessionId}`;
  const mergeReqId = `m-${sessionId}`;
  const taskCard: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: questionReqId,
    status: 'pending',
    questions: [
      {
        header: 'Confirm',
        question: 'Proceed?',
        options: [{ label: 'Yes', description: 'Go' }],
        multiSelect: false,
      },
    ],
    answers: null,
    askedFor: [`${OAR_QUESTION_SESSION_PREFIX}${sessionId}`],
    parkedAt: now,
  };
  const mergeCard: AskUserQuestionContent = {
    kind: ASK_USER_QUESTION_KIND,
    requestId: mergeReqId,
    status: 'pending',
    questions: [
      {
        header: 'Merge',
        question: 'Ship?',
        options: [{ label: 'Merge', description: 'Land' }],
        multiSelect: false,
      },
    ],
    answers: null,
    merge: { sessionId, headSha: 'abc1234', option: 'Merge' },
  };
  writeQuestion(srv.db, threadId, questionReqId, taskCard, now);
  writeQuestion(srv.db, threadId, mergeReqId, mergeCard, now + 1);
  return { questionReqId, mergeReqId };
}

function statusOf(srv: ReturnType<typeof bootServer>, id: string) {
  const row = srv.db.select().from(chiefMessage).where(eq(chiefMessage.id, id)).get();
  return row ? askQuestionContentOf(row.content)?.status : null;
}

describe('pending task and merge card cleanup cascade', () => {
  test('deleteTodo cancels pending cards for latestBuildId and todoRun without touching siblings', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const projectId = await postProject(s.app, 'Delete Todo Cascade');
    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = { id: `thr-${Math.random().toString(36).slice(2)}` };
    const tNow = nowMs();
    s.db
      .insert(chiefThread)
      .values({
        id: thread.id,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Main',
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: tNow,
        createdAt: tNow,
        updatedAt: tNow,
      })
      .run();
    const target = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'T1',
      spec: 'S1',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const sibling = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'T2',
      spec: 'S2',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    seedEndedSession(s, 'sess-dt-latest', projectId);
    seedEndedSession(s, 'sess-dt-prior', projectId);
    seedEndedSession(s, 'sess-dt-sibling', projectId);
    s.db.update(todo).set({ latestBuildId: 'sess-dt-latest' }).where(eq(todo.id, target.id)).run();
    s.db
      .update(todo)
      .set({ latestBuildId: 'sess-dt-sibling' })
      .where(eq(todo.id, sibling.id))
      .run();
    s.db
      .insert(todoRun)
      .values({ todoId: target.id, runId: 'sess-dt-prior', createdAt: nowMs() })
      .run();
    const cLatest = seedPendingCards(s, thread.id, 'sess-dt-latest');
    const cPrior = seedPendingCards(s, thread.id, 'sess-dt-prior');
    const cSib = seedPendingCards(s, thread.id, 'sess-dt-sibling');

    expect(deleteTodo(s.svc, target.id)).toBe(true);
    expect(statusOf(s, cLatest.questionReqId)).toBe('cancelled');
    expect(statusOf(s, cLatest.mergeReqId)).toBe('cancelled');
    expect(statusOf(s, cPrior.questionReqId)).toBe('cancelled');
    expect(statusOf(s, cPrior.mergeReqId)).toBe('cancelled');
    expect(statusOf(s, cSib.questionReqId)).toBe('pending');
    expect(statusOf(s, cSib.mergeReqId)).toBe('pending');
  });

  test('archiving a project cancels pending cards for ended sessions without touching other projects', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const p1 = await postProject(s.app, 'Archive P1');
    const p2 = await postProject(s.app, 'Archive P2');
    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = { id: `thr-${Math.random().toString(36).slice(2)}` };
    const tNow = nowMs();
    s.db
      .insert(chiefThread)
      .values({
        id: thread.id,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Main',
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: tNow,
        createdAt: tNow,
        updatedAt: tNow,
      })
      .run();
    const t1 = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId: p1,
      title: 'T1',
      spec: 'S1',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const t2 = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId: p2,
      title: 'T2',
      spec: 'S2',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    seedEndedSession(s, 'sess-ap-1', p1);
    seedEndedSession(s, 'sess-ap-2', p2);
    s.db.update(todo).set({ latestBuildId: 'sess-ap-1' }).where(eq(todo.id, t1.id)).run();
    s.db.update(todo).set({ latestBuildId: 'sess-ap-2' }).where(eq(todo.id, t2.id)).run();
    const c1 = seedPendingCards(s, thread.id, 'sess-ap-1');
    const c2 = seedPendingCards(s, thread.id, 'sess-ap-2');

    const res = await s.app.request(`/api/projects/${p1}/archive`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(statusOf(s, c1.questionReqId)).toBe('cancelled');
    expect(statusOf(s, c1.mergeReqId)).toBe('cancelled');
    expect(statusOf(s, c2.questionReqId)).toBe('pending');
    expect(statusOf(s, c2.mergeReqId)).toBe('pending');
  });

  test('deleting a project cancels pending cards in the team Coordinator thread without touching other projects', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const p1 = await postProject(s.app, 'Delete P1');
    const p2 = await postProject(s.app, 'Delete P2');
    const chiefRow = ensureChief(s.svc, s.team.id);
    const thread = { id: `thr-${Math.random().toString(36).slice(2)}` };
    const tNow = nowMs();
    s.db
      .insert(chiefThread)
      .values({
        id: thread.id,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Main',
        sessionRuntime: 'pi',
        sessionId: '',
        sessionOpenedAt: tNow,
        createdAt: tNow,
        updatedAt: tNow,
      })
      .run();
    const t1 = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId: p1,
      title: 'T1',
      spec: 'S1',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const t2 = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId: p2,
      title: 'T2',
      spec: 'S2',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    seedEndedSession(s, 'sess-dp-1', p1);
    seedEndedSession(s, 'sess-dp-2', p2);
    s.db.update(todo).set({ latestBuildId: 'sess-dp-1' }).where(eq(todo.id, t1.id)).run();
    s.db.update(todo).set({ latestBuildId: 'sess-dp-2' }).where(eq(todo.id, t2.id)).run();
    const c1 = seedPendingCards(s, thread.id, 'sess-dp-1');
    const c2 = seedPendingCards(s, thread.id, 'sess-dp-2');

    const res = await s.app.request(`/api/projects/${p1}`, { method: 'DELETE' });
    expect(res.status).toBe(204);
    expect(statusOf(s, c1.questionReqId)).toBe('cancelled');
    expect(statusOf(s, c1.mergeReqId)).toBe('cancelled');
    expect(statusOf(s, c2.questionReqId)).toBe('pending');
    expect(statusOf(s, c2.mergeReqId)).toBe('pending');
  });
});
