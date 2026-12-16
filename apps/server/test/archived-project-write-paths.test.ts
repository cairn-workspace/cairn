import { describe, expect, test } from 'vitest';
import { build, project, todo } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

const PROJECT = 'project-readonly';
const CARD = 'todo-readonly';
const ARCHIVED = `project ${PROJECT} is archived; unarchive it before changing it`;

function world() {
  const s = bootServer();
  s.db.insert(project).values({ id: PROJECT, teamId: s.team.id, name: 'Read only' }).run();
  s.db
    .insert(todo)
    .values({
      id: CARD,
      teamId: s.team.id,
      projectId: PROJECT,
      title: 'Read only',
      spec: 'spec',
      phase: 'todo',
      phaseAt: Date.now(),
      seqNum: 1,
      latestBuildId: 'build-readonly',
    })
    .run();
  s.db
    .insert(build)
    .values({
      id: 'build-readonly',
      todoId: CARD,
      withPlan: false,
      prevPhase: 'todo',
      triggerSource: 'user',
      createdAt: Date.now(),
      changes: [],
    })
    .run();
  return s;
}

async function archive(s: ReturnType<typeof bootServer>) {
  expect((await req(s.app, 'POST', `/api/projects/${PROJECT}/archive`)).status).toBe(200);
}

describe('an archived project refuses every todo write path', () => {
  test('start, steer, edit and create answer 409 with the archived message', async () => {
    const s = world();
    await archive(s);
    const start = await req(s.app, 'POST', `/api/todos/${CARD}/orchestrate`);
    expect(start.status).toBe(409);
    expect(((await start.json()) as { error: string }).error).toBe(ARCHIVED);
    const steer = await req(s.app, 'POST', `/api/todos/${CARD}/messages`, {
      content: 'go',
      clientMessageId: 'client-1',
    });
    expect(steer.status).toBe(409);
    expect(((await steer.json()) as { error: string }).error).toBe(ARCHIVED);
    const edit = await req(s.app, 'PATCH', `/api/todos/${CARD}`, { title: 'renamed' });
    expect(edit.status).toBe(409);
    expect(((await edit.json()) as { error: string }).error).toBe(ARCHIVED);
    const create = await req(s.app, 'POST', `/api/projects/${PROJECT}/todos`, {
      title: 'new',
      spec: 'spec',
    });
    expect(create.status).toBe(409);
    expect(((await create.json()) as { error: string }).error).toBe(ARCHIVED);
    const patchProject = await req(s.app, 'PATCH', `/api/projects/${PROJECT}`, {
      name: 'mutated',
    });
    expect(patchProject.status).toBe(409);
    expect(((await patchProject.json()) as { error: string }).error).toBe(ARCHIVED);
    s.dispose();
  });

  test('reads stay allowed and unarchive restores the writes', async () => {
    const s = world();
    await archive(s);
    const read = await req(s.app, 'GET', `/api/todos/${CARD}`);
    expect(read.status).toBe(200);
    expect((await req(s.app, 'POST', `/api/projects/${PROJECT}/unarchive`)).status).toBe(200);
    const patchProject = await req(s.app, 'PATCH', `/api/projects/${PROJECT}`, {
      name: 'Read only renamed',
    });
    expect(patchProject.status).toBe(200);
    expect(((await patchProject.json()) as { name: string }).name).toBe('Read only renamed');
    const edit = await req(s.app, 'PATCH', `/api/todos/${CARD}`, { title: 'renamed' });
    expect(edit.status).toBe(200);
    expect(((await edit.json()) as { title: string }).title).toBe('renamed');
    s.dispose();
  });

  test('archived work remains directly readable without looking active in Tasks', async () => {
    const s = world();
    await archive(s);
    const active = (await (await req(s.app, 'GET', '/api/projects')).json()) as {
      id: string;
    }[];
    expect(active.find((row) => row.id === PROJECT)).toBeUndefined();
    const projects = (await (
      await req(s.app, 'GET', '/api/projects?includeArchived=1')
    ).json()) as {
      id: string;
      archivedAt: number | null;
    }[];
    expect(projects.find((row) => row.id === PROJECT)?.archivedAt).toEqual(expect.any(Number));
    const own = (await (await req(s.app, 'GET', `/api/projects/${PROJECT}/todos`)).json()) as {
      id: string;
    }[];
    expect(own.map((row) => row.id)).toEqual([CARD]);
    const team = (await (await req(s.app, 'GET', '/api/todos')).json()) as { id: string }[];
    expect(team.map((row) => row.id)).toContain(CARD);
    const tasks = (await (await req(s.app, 'GET', '/api/tasks')).json()) as {
      entries: { kind: string; id?: string }[];
    };
    expect(tasks.entries.some((entry) => entry.kind === 'todo' && entry.id === CARD)).toBe(false);
    s.dispose();
  });

  test('moving a todo into an archived project is refused', async () => {
    const s = world();
    s.db.insert(project).values({ id: 'project-archived', teamId: s.team.id, name: 'A' }).run();
    expect((await req(s.app, 'POST', '/api/projects/project-archived/archive')).status).toBe(200);
    const move = await req(s.app, 'PATCH', `/api/todos/${CARD}`, { projectId: 'project-archived' });
    expect(move.status).toBe(409);
    s.dispose();
  });

  test('archived project secrets refuse POST, PATCH, and DELETE while unarchive restores them', async () => {
    const s = world();
    const createdProj = await req(s.app, 'POST', `/api/teams/${s.team.id}/secrets`, {
      name: 'ARCHIVED_PROJ_VAR',
      value: 'v1',
      kind: 'env',
      projectId: PROJECT,
    });
    expect(createdProj.status).toBe(201);
    const projSecret = (await createdProj.json()) as { id: string };
    const createdTeam = await req(s.app, 'POST', `/api/teams/${s.team.id}/secrets`, {
      name: 'TEAM_WIDE_VAR',
      value: 't1',
      kind: 'env',
    });
    expect(createdTeam.status).toBe(201);
    const teamSecret = (await createdTeam.json()) as { id: string };

    await archive(s);

    const postArchived = await req(s.app, 'POST', `/api/teams/${s.team.id}/secrets`, {
      name: 'NEW_ON_ARCHIVED',
      value: 'v2',
      kind: 'env',
      projectId: PROJECT,
    });
    expect(postArchived.status).toBe(409);
    expect(((await postArchived.json()) as { error: string }).error).toBe(ARCHIVED);

    const patchArchived = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/secrets/${projSecret.id}`,
      { value: 'mutated' },
    );
    expect(patchArchived.status).toBe(409);
    expect(((await patchArchived.json()) as { error: string }).error).toBe(ARCHIVED);

    const deleteArchived = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/secrets/${projSecret.id}`,
    );
    expect(deleteArchived.status).toBe(409);
    expect(((await deleteArchived.json()) as { error: string }).error).toBe(ARCHIVED);

    const patchTeam = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/secrets/${teamSecret.id}`,
      { value: 't2' },
    );
    expect(patchTeam.status).toBe(200);

    expect((await req(s.app, 'POST', `/api/projects/${PROJECT}/unarchive`)).status).toBe(200);

    const patchRestored = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/secrets/${projSecret.id}`,
      { value: 'v2' },
    );
    expect(patchRestored.status).toBe(200);

    const postRestored = await req(s.app, 'POST', `/api/teams/${s.team.id}/secrets`, {
      name: 'NEW_AFTER_UNARCHIVE',
      value: 'v3',
      kind: 'env',
      projectId: PROJECT,
    });
    expect(postRestored.status).toBe(201);

    const deleteRestored = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/secrets/${projSecret.id}`,
    );
    expect(deleteRestored.status).toBe(204);
    s.dispose();
  });

  test('archive, unarchive, stop-and-done, resume, and delete todo answer 409 on archived project and succeed after unarchive', async () => {
    const s = world();
    await archive(s);

    for (const [method, path, body] of [
      ['POST', `/api/todos/${CARD}/archive`, undefined],
      ['POST', `/api/todos/${CARD}/unarchive`, undefined],
      ['POST', `/api/todos/${CARD}/stop-and-done`, undefined],
      ['POST', `/api/todos/${CARD}/resume`, { resume: true }],
      ['DELETE', `/api/todos/${CARD}`, undefined],
    ] as const) {
      const res = await req(s.app, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(409);
      expect(((await res.json()) as { error: string }).error).toBe(ARCHIVED);
    }

    expect((await req(s.app, 'POST', `/api/projects/${PROJECT}/unarchive`)).status).toBe(200);

    expect((await req(s.app, 'POST', `/api/todos/${CARD}/archive`)).status).toBe(200);
    expect((await req(s.app, 'POST', `/api/todos/${CARD}/unarchive`)).status).toBe(200);
    expect((await req(s.app, 'POST', `/api/todos/${CARD}/stop-and-done`)).status).toBe(200);
    expect((await req(s.app, 'DELETE', `/api/todos/${CARD}`)).status).toBe(204);
    s.dispose();
  });
});
