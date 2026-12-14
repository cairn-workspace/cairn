import { searchResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { project, todo } from '../src/db/schema.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

async function withCorpus() {
  const s = bootServer();
  const projectId = await postProject(s.app, '官网重构');
  await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: '写贡献指南', spec: '' });
  await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'README 加 100%_覆盖 说明',
    spec: '',
  });
  const other = await postProject(s.app, 'data-pipeline');
  await req(s.app, 'POST', `/api/projects/${other}/todos`, { title: 'fix bug', spec: '' });
  return { ...s, projectId, other };
}

async function runSearch(s: TestServer, q: string | null) {
  const path = q === null ? '/api/search' : `/api/search?q=${encodeURIComponent(q)}`;
  const res = await req(s.app, 'GET', path);
  expect(res.status).toBe(200);
  return searchResponseSchema.parse(await res.json());
}

describe('GET /api/search (02 §6.3)', () => {
  test('two-set hits: todo.title / project.name LIKE', async () => {
    const s = await withCorpus();
    const hit = await runSearch(s, '指南');
    expect(hit.todos.map((t) => t.title)).toEqual(['写贡献指南']);
    expect(hit.todos[0]).toMatchObject({
      seqNum: 1,
      phase: 'todo',
      projectName: '官网重构',
      phaseAt: expect.any(Number),
    });
    expect(hit.projects).toEqual([]);

    const byProject = await runSearch(s, '官网');
    expect(byProject.projects).toEqual([{ id: s.projectId, name: '官网重构' }]);
    expect(byProject.todos).toEqual([]);
  });

  test('case-insensitive (SQLite LIKE built-in, ASCII); substrings hit', async () => {
    const s = await withCorpus();
    const hit = await runSearch(s, 'FIX');
    expect(hit.todos.map((t) => t.title)).toEqual(['fix bug']);
    const sub = await runSearch(s, 'EADME');
    expect(sub.todos).toHaveLength(1);
  });

  test('LIKE wildcards escaped literally: % and _ are not wildcards [design]', async () => {
    const s = await withCorpus();
    const pct = await runSearch(s, '%');
    expect(pct.todos.map((t) => t.title)).toEqual(['README 加 100%_覆盖 说明']);
    const us = await runSearch(s, '_');
    expect(us.todos.map((t) => t.title)).toEqual(['README 加 100%_覆盖 说明']);
    const literal = await runSearch(s, '100%_覆盖');
    expect(literal.todos).toHaveLength(1);
  });

  test('no results -> three empty arrays (the no-results copy = client canon, shared searchNoResultsCopy)', async () => {
    const s = await withCorpus();
    const miss = await runSearch(s, '不存在');
    expect(miss).toEqual({ todos: [], projects: [] });
  });

  test('empty q / missing q -> three empty arrays [design] (the empty-input go group = client behavior, r2 04)', async () => {
    const s = await withCorpus();
    expect(await runSearch(s, '')).toEqual({ todos: [], projects: [] });
    expect(await runSearch(s, null)).toEqual({ todos: [], projects: [] });
  });

  test('todos in a stable seqNum order (the panel grouping order [design])', async () => {
    const s = await withCorpus();
    const hit = await runSearch(s, '写');
    expect(hit.todos.map((t) => t.seqNum)).toEqual([...hit.todos.map((t) => t.seqNum)].sort());
  });

  test('excludes archived todos and personal-space todos from plain search (#5451)', async () => {
    const s = await withCorpus();
    const activeRes = await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, {
      title: 'leak-probe active todo',
      spec: '',
    });
    const archivedRes = await req(s.app, 'POST', `/api/projects/${s.projectId}/todos`, {
      title: 'leak-probe archived todo',
      spec: '',
    });
    expect(activeRes.status).toBe(201);
    expect(archivedRes.status).toBe(201);
    const archivedId = ((await archivedRes.json()) as { id: string }).id;
    s.db.update(todo).set({ archivedAt: Date.now() }).where(eq(todo.id, archivedId)).run();

    const spaceId = `space-${s.team.id}-${s.user.id}`;
    s.db
      .insert(project)
      .values({
        id: spaceId,
        name: '我的空间',
        teamId: s.team.id,
        personalOwnerId: s.user.id,
      })
      .run();
    s.db
      .insert(todo)
      .values({
        id: 'personal-space-todo',
        teamId: s.team.id,
        projectId: spaceId,
        title: 'leak-probe personal space todo',
        phase: 'todo',
        phaseAt: Date.now(),
        seqNum: 99,
      })
      .run();

    const hit = await runSearch(s, 'leak-probe');
    expect(hit.todos.map((t) => t.title)).toEqual(['leak-probe active todo']);
  });
});
