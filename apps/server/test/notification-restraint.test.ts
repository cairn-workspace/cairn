import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session, todo } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { listNeedsYou } from '../src/services/tasks/needs-you.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

describe('Area 4 (Server): 5-Layer Notification Restraint', () => {
  test('listNeedsYou filters out dispatched child workers while keeping top-level owner tasks', async () => {
    const s = boot();
    const projectId = await postProject(s.app, 'needs-you-filter');
    const chiefRow = ensureChief(s.svc, s.team.id);
    const parentThread = coordinatorThreadRow(s.svc, chiefRow);

    const parentTodo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Top-level owner task',
        spec: 'Needs owner input',
      })
    ).json()) as { id: string };

    const childTodo = (await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Child worker task',
        spec: 'Spawned by coordinator',
      })
    ).json()) as { id: string };

    // Put both into needs_input
    s.db.update(todo).set({ phase: 'needs_input' }).where(eq(todo.id, parentTodo.id)).run();

    const childSessionId = 'child-sess-1';
    s.db
      .insert(session)
      .values({
        id: childSessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'claude',
        parentChiefThreadId: parentThread.id,
        status: 'waiting_question',
        epochCursors: {},
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      .run();
    s.db
      .update(todo)
      .set({ phase: 'needs_input', latestBuildId: childSessionId })
      .where(eq(todo.id, childTodo.id))
      .run();

    const needsYou = listNeedsYou({ db: s.db }, s.team.id);
    const ids = needsYou.current.map((item) => item.todo.id);
    expect(ids).toContain(parentTodo.id);
    expect(ids).not.toContain(childTodo.id);
  });
});
