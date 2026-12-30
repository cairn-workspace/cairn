import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { todo } from '../src/db/schema.js';
import { PhaseTransitionError } from '../src/services/tasks/phase.js';
import { setTodoPhase } from '../src/services/tasks/todos.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function insertTodo(s: ReturnType<typeof bootServer>, id: string, phase: 'todo' | 'building') {
  s.db
    .insert(todo)
    .values({
      id,
      teamId: s.team.id,
      seqNum: id === 'todo-stop-1' ? 83272 : 83273,
      title: `Todo ${id}`,
      spec: 'verify setTodoPhase cause forwarding',
      phase,
      phaseAt: Date.now(),
      hasChanges: false,
      createdBy: s.user.id,
      ownerId: s.user.id,
      v: 1,
    })
    .run();
}

describe('setTodoPhase cause forwarding (#8327)', () => {
  it('forwards cause="stop" through transitionTodoPhase so building -> stopped succeeds', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    insertTodo(s, 'todo-stop-1', 'building');

    expect(() => setTodoPhase(s.svc, 'todo-stop-1', 'stopped')).toThrow(PhaseTransitionError);
    const unchanged = s.db.select().from(todo).where(eq(todo.id, 'todo-stop-1')).get();
    expect(unchanged?.phase).toBe('building');
    expect(unchanged?.v).toBe(1);

    const stopped = setTodoPhase(s.svc, 'todo-stop-1', 'stopped', {}, { cause: 'stop' });
    expect(stopped?.phase).toBe('stopped');
    const persisted = s.db.select().from(todo).where(eq(todo.id, 'todo-stop-1')).get();
    expect(persisted?.phase).toBe('stopped');
    expect(persisted?.v).toBe(2);
  });

  it('rejects cause="stop" from settled phase todo', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    insertTodo(s, 'todo-stop-2', 'todo');

    expect(() => setTodoPhase(s.svc, 'todo-stop-2', 'stopped', {}, { cause: 'stop' })).toThrow(
      PhaseTransitionError,
    );
    const persisted = s.db.select().from(todo).where(eq(todo.id, 'todo-stop-2')).get();
    expect(persisted?.phase).toBe('todo');
    expect(persisted?.v).toBe(1);
  });
});
