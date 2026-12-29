import { describe, expect, test } from 'vitest';
import { bootServer, postProject, req } from './helpers.js';

const ACTIVE = new Set(['needs_input', 'working', 'up_next', 'failed']);

interface TodoRow {
  id: string;
  section: string | null;
  spec: string;
  buildHistory: unknown[];
  request?: unknown;
  decisions?: unknown;
}

interface Boot {
  todos: TodoRow[];
  archivedTodos: TodoRow[];
  tasks: { entries: { kind: string; id?: string; section?: string | null }[] };
}

async function boot(s: ReturnType<typeof bootServer>, mode: 'full' | 'skeleton'): Promise<Boot> {
  const res = await s.app.request(`/api/bootstrap?teamId=${s.team.id}&mode=${mode}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Boot;
}

describe('GET /api/bootstrap?mode=skeleton task list', () => {
  test('keeps every unarchived task, trimmed, so the client lists do not lose rows', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, '骨架验证');
    const created: string[] = [];
    for (const title of ['待办', '进行中', '已完成', '已归档']) {
      const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title,
        spec: `## ${title}\n\n这是一段很长的任务正文，用来证明骨架不会带上它。`,
      });
      expect(res.status).toBe(201);
      created.push(((await res.json()) as { id: string }).id);
    }
    const done = created[2];
    expect(done).toBeDefined();
    const patch = await req(s.app, 'PATCH', `/api/todos/${done}`, { phase: 'done' });
    expect(patch.status).toBe(200);
    const archived = created[3];
    expect(archived).toBeDefined();
    const archRes = await req(s.app, 'POST', `/api/todos/${archived}/archive`, {});
    expect(archRes.status).toBe(200);

    const full = await boot(s, 'full');
    const settled = full.todos.filter((todo) => !ACTIVE.has(todo.section ?? ''));
    expect(settled.length).toBeGreaterThan(0);

    const skeleton = await boot(s, 'skeleton');
    expect(skeleton.todos.map((todo) => todo.id).sort()).toEqual(
      full.todos.map((todo) => todo.id).sort(),
    );
    for (const todo of skeleton.todos) {
      expect(todo.spec).toBe('');
      expect(todo.buildHistory).toEqual([]);
      expect('request' in todo).toBe(false);
      expect('decisions' in todo).toBe(false);
    }
    expect(skeleton.archivedTodos.map((todo) => todo.id).sort()).toEqual(
      full.archivedTodos.map((todo) => todo.id).sort(),
    );
    expect(skeleton.archivedTodos.length).toBe(1);
    for (const todo of skeleton.archivedTodos) {
      expect(todo.spec).toBe('');
      expect(todo.buildHistory).toEqual([]);
      expect('request' in todo).toBe(false);
      expect('decisions' in todo).toBe(false);
    }

    const fullTaskIds = full.tasks.entries
      .filter((e) => e.kind === 'todo')
      .map((e) => e.id)
      .sort();
    const skeletonTaskIds = skeleton.tasks.entries
      .filter((e) => e.kind === 'todo')
      .map((e) => e.id)
      .sort();
    expect(skeletonTaskIds).toEqual(fullTaskIds);
  });

  test('reads the skeleton mode from the request header', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, '头模式');
    const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
      title: '头模式任务',
      spec: '一段正文',
    });
    expect(created.status).toBe(201);

    const bare = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`);
    const headered = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`, {
      headers: { 'x-cairn-bootstrap-mode': 'skeleton' },
    });
    const bareBody = (await bare.json()) as Boot;
    const headerBody = (await headered.json()) as Boot;
    expect(bareBody.todos[0]?.spec).toBe('一段正文');
    expect(headerBody.todos[0]?.spec).toBe('');
    expect(headered.headers.get('vary')).toContain('X-Cairn-Bootstrap-Mode');
  });
});
