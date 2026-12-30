import { eq } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { todo } from '../src/db/schema.js';
import { PhaseTransitionError } from '../src/services/tasks/phase.js';
import { transitionTodoPhase } from '../src/services/tasks/todo-writers.js';
import { bootServer } from './helpers.js';

describe('transitionTodoPhase', () => {
  it('enforces assertPhaseTransition and optimistic lock v + 1 atomically', async () => {
    const s = await bootServer();
    const now = Date.now();
    const id = 'todo-trans-1';
    s.db
      .insert(todo)
      .values({
        id,
        teamId: s.team.id,
        seqNum: 83271,
        title: 'Transition test',
        spec: 'verify transitionTodoPhase',
        phase: 'todo',
        phaseAt: now,
        hasChanges: false,
        createdBy: s.user.id,
        ownerId: s.user.id,
        v: 1,
      })
      .run();

    expect(() =>
      transitionTodoPhase(s.db, {
        todoId: id,
        from: 'todo',
        to: 'done',
        expectedVersion: 1,
      }),
    ).toThrow(PhaseTransitionError);

    const stale = transitionTodoPhase(s.db, {
      todoId: id,
      from: 'todo',
      to: 'queued',
      expectedVersion: 99,
    });
    expect(stale).toEqual({ changed: false, changes: 0 });
    expect(s.db.select().from(todo).where(eq(todo.id, id)).get()?.phase).toBe('todo');
    expect(s.db.select().from(todo).where(eq(todo.id, id)).get()?.v).toBe(1);

    const ok = transitionTodoPhase(s.db, {
      todoId: id,
      from: 'todo',
      to: 'queued',
      expectedVersion: 1,
    });
    expect(ok).toEqual({ changed: true, changes: 1 });
    const row = s.db.select().from(todo).where(eq(todo.id, id)).get();
    expect(row?.phase).toBe('queued');
    expect(row?.v).toBe(2);

    const stopOk = transitionTodoPhase(s.db, {
      todoId: id,
      from: 'queued',
      to: 'stopped',
      cause: 'stop',
      expectedVersion: 2,
      phaseAt: now + 500,
      lastRunAt: now + 400,
      latestBuildId: 'build-8327',
      hasChanges: true,
      extra: { title: 'Transitioned title' },
    });
    expect(stopOk).toEqual({ changed: true, changes: 1 });
    const stoppedRow = s.db.select().from(todo).where(eq(todo.id, id)).get();
    expect(stoppedRow?.phase).toBe('stopped');
    expect(stoppedRow?.v).toBe(3);
    expect(stoppedRow?.phaseAt).toBe(now + 500);
    expect(stoppedRow?.lastRunAt).toBe(now + 400);
    expect(stoppedRow?.latestBuildId).toBe('build-8327');
    expect(stoppedRow?.hasChanges).toBe(true);
    expect(stoppedRow?.title).toBe('Transitioned title');
  });
});
