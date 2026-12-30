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
  const threadId = 'chief-thread-origin-1';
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
  const sessionId = 'sess-origin-1';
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
  const todoId = 'todo-origin-1';
  s.db
    .insert(todo)
    .values({
      id: todoId,
      teamId: s.team.id,
      title: 'Build payment checkout',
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

describe('server forces unforgeable ask_user origin', () => {
  test('coordinator question carries coordinator origin', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { threadId } = seedThreadAndTodo(s);
    const { content } = createOrGetQuestion(
      { db: s.db, hub: s.hub, user: s.user },
      {
        threadId,
        requestId: 'req-coord-origin-1',
        questions: [
          {
            header: 'Scope',
            question: 'Should we ship this today?',
            options: [{ label: 'Yes' }, { label: 'Later' }],
          },
        ],
        askedFor: ['req-coord-origin-1'],
      },
    );
    expect(content.origin).toEqual({ kind: 'coordinator' });
  });

  test('worker forwarded question carries worker origin with todoId and title', () => {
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
          requestId: 'req-worker-origin-1',
          questions: [
            {
              header: 'API',
              question: 'Use v2 endpoint?',
              options: [{ label: 'Use v2' }, { label: 'Keep v1' }],
            },
          ],
        },
      },
    );
    expect(forwarded.content.origin).toEqual({
      kind: 'worker',
      todoId,
      title: 'Build payment checkout',
    });
  });
});
