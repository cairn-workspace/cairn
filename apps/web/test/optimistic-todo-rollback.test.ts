import type { TasksQuery, TodoRecord } from '@cairn/shared';
import { QueryClient } from '@tanstack/react-query';
import { describe, expect, test } from 'vitest';
import { applyTodoDoc, optimisticTodo } from '../src/api/team-stream-cache.js';
import { keepNewerTodo } from '../src/api/todo-freshness.js';

function makeTodo(overrides: Partial<TodoRecord> = {}): TodoRecord {
  return {
    id: 'todo_5833',
    teamId: 'team_1',
    projectId: 'proj_1',
    seqNum: 1,
    title: 'initial-v1',
    spec: 'spec-v1',
    phase: 'open',
    phaseAt: 1000,
    section: 'up_next',
    orderIndex: 0,
    v: 1,
    createdAt: 1000,
    updatedAt: 1000,
    archivedAt: null,
    ...overrides,
  } as TodoRecord;
}

describe('optimisticTodo rollback version freshness (#5833)', () => {
  test('rollback restores newer SSE v2 fields across all caches', async () => {
    const qc = new QueryClient();
    const teamId = 'team_1';
    const v1 = makeTodo({ v: 1, title: 'initial-v1' });
    const v2 = makeTodo({ v: 2, title: 'server-v2' });
    qc.setQueryData<TodoRecord>(['todo', v1.id], v1);
    qc.setQueryData<TodoRecord[]>(['todos', teamId], [v1]);
    qc.setQueryData<TasksQuery>(['tasks', teamId], {
      entries: [{ kind: 'todo', ...v1, section: 'up_next' }],
    });

    const opt = await optimisticTodo(qc, teamId, v1.id, { title: 'optimistic-edit' });
    applyTodoDoc(qc, teamId, v2);
    opt.rollback();

    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.v).toBe(2);
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.title).toBe('server-v2');
    expect(qc.getQueryData<TodoRecord[]>(['todos', teamId])?.[0]?.title).toBe('server-v2');
    const taskEntry = qc.getQueryData<TasksQuery>(['tasks', teamId])?.entries[0];
    expect(taskEntry?.kind === 'todo' ? taskEntry.title : undefined).toBe('server-v2');
  });

  test('rollback restores newer query-fetched v2 fields recorded via keepNewerTodo', async () => {
    const qc = new QueryClient();
    const v1 = makeTodo({ v: 1, title: 'initial-v1' });
    const v2 = makeTodo({ v: 2, title: 'fetched-v2' });
    qc.setQueryData<TodoRecord>(['todo', v1.id], v1);
    const opt = await optimisticTodo(qc, 'team_1', v1.id, { title: 'optimistic-edit' });
    const merged = keepNewerTodo(qc.getQueryData(['todo', v1.id]), v2) as TodoRecord;
    qc.setQueryData<TodoRecord>(['todo', v1.id], merged);
    opt.rollback();
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.v).toBe(2);
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.title).toBe('fetched-v2');
  });

  test('overlapping optimistic patches keep remaining patch while reverting rolled-back field to v2', async () => {
    const qc = new QueryClient();
    const v1 = makeTodo({ v: 1, title: 'initial-v1', spec: 'spec-v1' });
    const v2 = makeTodo({ v: 2, title: 'server-v2', spec: 'spec-v2' });
    qc.setQueryData<TodoRecord>(['todo', v1.id], v1);
    const optTitle = await optimisticTodo(qc, 'team_1', v1.id, { title: 'opt-title' });
    const optSpec = await optimisticTodo(qc, 'team_1', v1.id, { spec: 'opt-spec' });
    applyTodoDoc(qc, 'team_1', v2);

    optTitle.rollback();
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.title).toBe('server-v2');
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.spec).toBe('opt-spec');

    optSpec.rollback();
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.title).toBe('server-v2');
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.spec).toBe('spec-v2');
  });

  test('rollback without newer server doc restores v1 fields cleanly', async () => {
    const qc = new QueryClient();
    const v1 = makeTodo({ v: 1, title: 'initial-v1' });
    qc.setQueryData<TodoRecord>(['todo', v1.id], v1);
    const opt = await optimisticTodo(qc, 'team_1', v1.id, { title: 'optimistic-edit' });
    opt.rollback();
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.v).toBe(1);
    expect(qc.getQueryData<TodoRecord>(['todo', v1.id])?.title).toBe('initial-v1');
  });
});
