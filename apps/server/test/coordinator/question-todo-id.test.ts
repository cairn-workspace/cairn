import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, session, todo } from '../../src/db/schema.js';
import { createOrGetQuestion } from '../../src/services/coordinator/coordinator-questions.js';
import { ensureChief } from '../../src/services/coordinator/coordinator-store.js';
import { forwardOarQuestion } from '../../src/services/oar/oar-control-plane-hooks.js';
import { bootServer, type TestServer } from '../helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function seedThreadAndTodo(s: TestServer) {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  const threadId = 'chief-thread-q-todo';
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
  const sessionId = 'sess-q-todo-1';
  s.db
    .insert(session)
    .values({
      id: sessionId,
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'claude',
      epochCursors: {},
      status: 'active',
      createdAt: now,
      updatedAt: now,
    })
    .run();
  const todoId = 'todo-q-link-1';
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      title: 'Ship merge receipt',
      spec: '',
      orderIndex: 1,
      phase: 'waiting_merge',
      phaseAt: now,
      seqNum: 1,
      latestBuildId: sessionId,
    })
    .run();
  return { threadId, sessionId, todoId };
}

describe('question cards carry linked todoId', () => {
  test('forwardOarQuestion attaches todoId from linked session todo', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { threadId, sessionId, todoId } = seedThreadAndTodo(s);
    const forwarded = forwardOarQuestion(
      { db: s.db, hub: s.hub, user: s.user },
      {
        teamId: s.team.id,
        sessionId,
        parentChiefThreadId: threadId,
        record: {
          kind: 'ask_user',
          requestId: 'req-worker-q-1',
          questions: [
            {
              header: 'Deploy',
              question: 'Continue with staging?',
              options: [{ label: 'Yes' }, { label: 'No' }],
            },
          ],
        },
      },
    );
    expect(forwarded.content.todoId).toBe(todoId);
  });

  test('createOrGetQuestion with merge attaches todoId from merge session', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { threadId, sessionId, todoId } = seedThreadAndTodo(s);
    const created = createOrGetQuestion(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId,
        requestId: 'req-merge-q-1',
        askedFor: ['req-merge-q-1'],
        questions: [
          {
            header: 'Merge',
            question: 'Merge to main?',
            options: [{ label: 'Merge' }, { label: 'Revise' }],
          },
        ],
        merge: {
          sessionId,
          headSha: 'abc1234',
          option: 'Merge',
        },
      },
    );
    expect(created.content.todoId).toBe(todoId);
  });
});
