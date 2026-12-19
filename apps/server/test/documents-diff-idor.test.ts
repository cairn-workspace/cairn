import { afterAll, describe, expect, test } from 'vitest';
import { build, plan, project, team, todo } from '../src/db/schema.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

function world(): TestServer {
  const s = bootServer();
  servers.push(s);
  return s;
}

describe('GET /api/documents/:id/diff team ownership', () => {
  test('rejects cross-team plan document diff with 404 while allowing same-team diff', async () => {
    const s = world();
    const now = Date.now();

    s.db.insert(team).values({ id: 'other-team-idor', name: 'Other Team', createdAt: now }).run();
    s.db
      .insert(project)
      .values([
        { id: 'proj-own', name: 'Own Proj', teamId: s.team.id },
        { id: 'proj-other', name: 'Other Proj', teamId: 'other-team-idor' },
      ])
      .run();
    s.db
      .insert(todo)
      .values([
        {
          id: 'todo-own',
          teamId: s.team.id,
          projectId: 'proj-own',
          title: 'Own',
          phaseAt: now,
          seqNum: 1,
        },
        {
          id: 'todo-other',
          teamId: 'other-team-idor',
          projectId: 'proj-other',
          title: 'Other',
          phaseAt: now,
          seqNum: 1,
        },
      ])
      .run();
    s.db
      .insert(build)
      .values([
        {
          id: 'build-own',
          todoId: 'todo-own',
          withPlan: true,
          triggerSource: 'user',
          createdAt: now,
        },
        {
          id: 'build-other',
          todoId: 'todo-other',
          withPlan: true,
          triggerSource: 'user',
          createdAt: now,
        },
      ])
      .run();
    s.db
      .insert(plan)
      .values([
        {
          id: 'own-plan-v1',
          buildId: 'build-own',
          version: 1,
          content: 'OWN_V1_LINE',
          createdAt: now,
        },
        {
          id: 'own-plan-v2',
          buildId: 'build-own',
          version: 2,
          content: 'OWN_V2_LINE',
          createdAt: now,
        },
        {
          id: 'other-plan-v1',
          buildId: 'build-other',
          version: 1,
          content: 'SECRET_V1_LINE',
          createdAt: now,
        },
        {
          id: 'other-plan-v2',
          buildId: 'build-other',
          version: 2,
          content: 'SECRET_V2_LINE',
          createdAt: now,
        },
      ])
      .run();

    const crossRes = await req(s.app, 'GET', '/api/documents/other-plan-v2/diff');
    expect(crossRes.status).toBe(404);
    expect(await crossRes.text()).not.toContain('SECRET_V1_LINE');

    const crossExplicit = await req(
      s.app,
      'GET',
      '/api/documents/other-plan-v2/diff?againstVersion=1',
    );
    expect(crossExplicit.status).toBe(404);

    const ownRes = await req(s.app, 'GET', '/api/documents/own-plan-v2/diff');
    expect(ownRes.status).toBe(200);
    const body = (await ownRes.json()) as {
      documentId: string;
      fromVersion: number;
      toVersion: number;
    };
    expect(body.documentId).toBe('own-plan-v2');
    expect(body.fromVersion).toBe(1);
    expect(body.toVersion).toBe(2);
  });
});
