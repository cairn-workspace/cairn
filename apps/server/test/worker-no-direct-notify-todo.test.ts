import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { notification } from '../src/db/schema.js';
import { routeOarLifecycleOutcome } from '../src/runtime/oar/oar-control-plane-hooks.js';
import { createTodo, updateTodo } from '../src/runtime/tasks/todos.js';
import { bootServer, seedResearchProject } from './helpers.js';

describe('Worker lifecycle transitions never emit owner todo notifications directly', () => {
  test('routeOarLifecycleOutcome returns routing metadata without inserting notification rows', () => {
    const s = bootServer();
    try {
      const target = {
        id: 'todo-worker-1',
        teamId: s.team.id,
        title: 'Worker task',
        projectId: null,
        seqNum: 1,
      };
      for (const outcome of [
        'completed',
        'failed',
        'needs_attention',
        'waiting_question',
        'waiting_approval',
        'rate_limited',
      ] as const) {
        const result = routeOarLifecycleOutcome(
          { db: s.db, hub: s.hub, user: s.user, vapidKeys: s.vapidKeys },
          target,
          outcome,
        );
        expect(result.notification).toBeNull();
        expect(result.delivery).toEqual({ status: 'none', target: null, dueAt: null });
      }
      const rows = s.db
        .select()
        .from(notification)
        .where(eq(notification.entityId, target.id))
        .all();
      expect(rows).toEqual([]);
    } finally {
      s.dispose();
    }
  });

  test('transitioning a todo to done does not emit a direct todo_done notification', () => {
    const s = bootServer();
    try {
      const proj = seedResearchProject(s.db, s.team.id);
      const todo = createTodo(
        { db: s.db, hub: s.hub, user: s.user, machineHub: s.machineHub },
        {
          teamId: s.team.id,
          projectId: proj.id,
          title: 'Direct worker completion',
          spec: '',
          createdBy: s.user.id,
          ownerId: s.user.id,
        },
      );
      updateTodo({ db: s.db, hub: s.hub, user: s.user, machineHub: s.machineHub }, todo.id, {
        phase: 'queued',
      });
      updateTodo({ db: s.db, hub: s.hub, user: s.user, machineHub: s.machineHub }, todo.id, {
        phase: 'building',
      });
      updateTodo({ db: s.db, hub: s.hub, user: s.user, machineHub: s.machineHub }, todo.id, {
        phase: 'done',
      });
      const rows = s.db.select().from(notification).where(eq(notification.entityId, todo.id)).all();
      expect(rows).toEqual([]);
    } finally {
      s.dispose();
    }
  });
});
