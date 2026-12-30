import { todoDocEventSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { build as buildTable, todo as todoTable } from '../src/db/schema.js';
import { newUuidv7 } from '../src/lib/ids.js';
import { setTodoPhase } from '../src/services/tasks/todos.js';
import { bootServer, openStream, postProject, req, type TestServer } from './helpers.js';

async function withConfirmTodo(): Promise<TestServer & { todoId: string }> {
  const s = bootServer({ pingIntervalMs: 100 });
  const projectId = await postProject(s.app);
  const todoDoc = (await (
    await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: '写周报', spec: '' })
  ).json()) as { id: string };
  // The legacy step queue is retired; seed the live build row that a queued
  // OAR session leaves behind before driving the phase transitions.
  const buildId = newUuidv7();
  s.db
    .insert(buildTable)
    .values({
      id: buildId,
      todoId: todoDoc.id,
      withPlan: false,
      triggerSource: 'user',
      createdAt: Date.now(),
    })
    .run();
  s.db.update(todoTable).set({ latestBuildId: buildId }).where(eq(todoTable.id, todoDoc.id)).run();
  // OAR vNext drops the todo -> planning edge; an unstarted task moves straight
  // to confirm when a plan is presented.
  setTodoPhase(s.svc, todoDoc.id, 'needs_input');
  return { ...s, todoId: todoDoc.id };
}

function rowOf(s: TestServer, todoId: string) {
  return s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()!;
}

describe('phase funnel same-phase idempotency (the XMON-59 main break)', () => {
  test('a same-phase replay does not throw and returns the current record; zero side effects (v/phaseAt unchanged, no new todo doc frame)', async () => {
    const s = await withConfirmTodo();
    try {
      const before = rowOf(s, s.todoId);
      const rec = setTodoPhase(s.svc, s.todoId, 'needs_input');
      expect(rec?.phase).toBe('needs_input');
      const after = rowOf(s, s.todoId);
      expect(after.v).toBe(before.v);
      expect(after.phaseAt).toBe(before.phaseAt);

      const stream = await openStream(s.app, s.team.id);
      try {
        setTodoPhase(s.svc, s.todoId, 'needs_input');
        await expect(stream.next((ev) => ev.type === 'todo', 300)).rejects.toThrow(/timeout/);
      } finally {
        stream.close();
      }
    } finally {
      s.dispose();
    }
  });

  test('same phase + the hasPlan companion bit: stored + v+1 + a todo doc event (phase/phaseAt unchanged)', async () => {
    const s = await withConfirmTodo();
    const stream = await openStream(s.app, s.team.id);
    try {
      const before = rowOf(s, s.todoId);
      expect(before.hasPlan).toBe(false);
      const rec = setTodoPhase(s.svc, s.todoId, 'needs_input', { hasPlan: true });
      const after = rowOf(s, s.todoId);
      expect(after.hasPlan).toBe(true);
      expect(after.v).toBe(before.v + 1);
      expect(after.phase).toBe('needs_input');
      expect(after.phaseAt).toBe(before.phaseAt);
      expect(rec?.hasPlan).toBe(true);

      const ev = todoDocEventSchema.parse(await stream.next((e) => e.type === 'todo', 3000));
      expect(ev.doc).toMatchObject({ id: s.todoId, phase: 'needs_input', hasPlan: true });
    } finally {
      stream.close();
      s.dispose();
    }
  });

  test('idempotency does not relax illegal edges: confirm -> todo still throws (a phase pair outside the transition table)', async () => {
    const s = await withConfirmTodo();
    try {
      expect(() => setTodoPhase(s.svc, s.todoId, 'todo')).toThrow();
    } finally {
      s.dispose();
    }
  });

  test('a real transition edge still writes and publishes: the confirm -> building event always fires (a changed phase does not swallow the event)', async () => {
    const s = await withConfirmTodo();
    const stream = await openStream(s.app, s.team.id);
    try {
      const before = rowOf(s, s.todoId);
      const rec = setTodoPhase(s.svc, s.todoId, 'building');
      const after = rowOf(s, s.todoId);
      expect(rec?.phase).toBe('building');
      expect(after.v).toBe(before.v + 1);
      expect(after.phaseAt).toBeGreaterThanOrEqual(before.phaseAt);
      const ev = todoDocEventSchema.parse(await stream.next((e) => e.type === 'todo', 3000));
      expect(ev.doc).toMatchObject({ id: s.todoId, phase: 'building' });
    } finally {
      stream.close();
      s.dispose();
    }
  });
});
