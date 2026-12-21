import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { project, todo } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { setTodoArchived } from '../src/services/tasks/todos.js';
import { bootServer, req } from './helpers.js';

describe('archived project blocks MCP archive_todos/unarchive_todos and setTodoArchived', () => {
  test('rejects archive_todos (normal & close), unarchive_todos, and direct setTodoArchived with 409', async () => {
    const s = bootServer();
    const projectId = 'proj-arch-mcp-5830';
    const activeTodoId = 'todo-active-5830';
    const closedTodoId = 'todo-closed-5830';
    const closedAt = Date.now() - 10_000;

    s.db
      .insert(project)
      .values({ id: projectId, teamId: s.team.id, name: 'Archived MCP Test' })
      .run();
    s.db
      .insert(todo)
      .values([
        {
          id: activeTodoId,
          teamId: s.team.id,
          projectId,
          title: 'Active Todo',
          spec: 'spec',
          phase: 'todo',
          phaseAt: closedAt,
          seqNum: 1,
          v: 1,
        },
        {
          id: closedTodoId,
          teamId: s.team.id,
          projectId,
          title: 'Closed Todo',
          spec: 'spec',
          phase: 'closed',
          phaseAt: closedAt,
          archivedAt: closedAt,
          seqNum: 2,
          v: 2,
        },
      ])
      .run();

    const archiveRes = await req(s.app, 'POST', `/api/projects/${projectId}/archive`);
    expect(archiveRes.status).toBe(200);

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-arch-5830',
      threadId: 'chief-arch-5830',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const archiveTool = tools.find((tool) => tool.name === 'archive_todos');
    const unarchiveTool = tools.find((tool) => tool.name === 'unarchive_todos');
    expect(archiveTool).toBeDefined();
    expect(unarchiveTool).toBeDefined();

    const expectedMsg = `project ${projectId} is archived; unarchive it before changing it`;

    await expect(archiveTool!.invoke({ todoIds: [activeTodoId] })).rejects.toMatchObject({
      status: 409,
      message: expectedMsg,
    });
    await expect(
      archiveTool!.invoke({ todoIds: [activeTodoId], close: true }),
    ).rejects.toMatchObject({
      status: 409,
      message: expectedMsg,
    });
    await expect(unarchiveTool!.invoke({ todoIds: [closedTodoId] })).rejects.toMatchObject({
      status: 409,
      message: expectedMsg,
    });

    const svc = { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user };
    expect(() => setTodoArchived(svc, activeTodoId, true)).toThrow(expectedMsg);
    expect(() => setTodoArchived(svc, closedTodoId, false)).toThrow(expectedMsg);

    const activeAfter = s.db.select().from(todo).where(eq(todo.id, activeTodoId)).get();
    const closedAfter = s.db.select().from(todo).where(eq(todo.id, closedTodoId)).get();
    expect(activeAfter).toMatchObject({ archivedAt: null, phase: 'todo', v: 1 });
    expect(closedAfter).toMatchObject({ archivedAt: closedAt, phase: 'closed', v: 2 });
  });
});
