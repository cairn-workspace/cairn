import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { build, chief, message, todo } from '../src/db/schema.js';
import { createAutonomousTodo, deleteTodo } from '../src/services/tasks/todos.js';
import { bootServer, postProject } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  while (disposables.length > 0) disposables.pop()?.();
});

describe('deleteTodo cleanup parity with deleteProject', () => {
  test('deletes build messages and prunes chief.watches for the deleted todo without touching siblings', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const projectId = await postProject(s.app, 'Cleanup Test');

    const target = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Target task',
      spec: 'Delete me cleanly.',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    const sibling = createAutonomousTodo(s.svc, {
      teamId: s.team.id,
      projectId,
      title: 'Sibling task',
      spec: 'Keep me intact.',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });

    const now = Date.now();
    const targetBuildId = 'bld_target_cleanup';
    const siblingBuildId = 'bld_sibling_cleanup';
    s.db
      .insert(build)
      .values([
        {
          id: targetBuildId,
          todoId: target.id,
          withPlan: false,
          triggerSource: 'user',
          createdAt: now,
        },
        {
          id: siblingBuildId,
          todoId: sibling.id,
          withPlan: false,
          triggerSource: 'user',
          createdAt: now,
        },
      ])
      .run();
    s.db
      .insert(message)
      .values([
        {
          id: 'msg_target_cleanup',
          conversationId: targetBuildId,
          role: 'assistant',
          content: [{ type: 'text', text: 'target output' }],
          createdAt: now,
        },
        {
          id: 'msg_sibling_cleanup',
          conversationId: siblingBuildId,
          role: 'assistant',
          content: [{ type: 'text', text: 'sibling output' }],
          createdAt: now,
        },
      ])
      .run();
    s.db
      .insert(chief)
      .values({
        id: 'chf_cleanup_test',
        userId: s.user.id,
        teamId: s.team.id,
        watches: [
          {
            todoId: target.id,
            projectId,
            seqNum: target.seqNum,
            title: target.title,
            projectName: 'Cleanup Test',
            phase: target.phase,
            reason: 'watch target',
            createdAt: now,
            threadId: 'thr_1',
            threadTitle: 'Main',
          },
          {
            todoId: sibling.id,
            projectId,
            seqNum: sibling.seqNum,
            title: sibling.title,
            projectName: 'Cleanup Test',
            phase: sibling.phase,
            reason: 'watch sibling',
            createdAt: now,
            threadId: 'thr_1',
            threadTitle: 'Main',
          },
        ],
        createdAt: now,
      })
      .run();

    expect(deleteTodo(s.svc, target.id)).toBe(true);

    expect(s.db.select().from(todo).where(eq(todo.id, target.id)).all()).toHaveLength(0);
    expect(s.db.select().from(build).where(eq(build.id, targetBuildId)).all()).toHaveLength(0);
    expect(
      s.db.select().from(message).where(eq(message.conversationId, targetBuildId)).all(),
    ).toHaveLength(0);

    expect(
      s.db.select().from(message).where(eq(message.conversationId, siblingBuildId)).all(),
    ).toHaveLength(1);

    const chiefRow = s.db.select().from(chief).where(eq(chief.id, 'chf_cleanup_test')).get();
    expect(chiefRow?.watches.map((w) => w.todoId)).toEqual([sibling.id]);
  });
});
