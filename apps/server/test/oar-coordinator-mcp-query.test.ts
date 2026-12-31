import { afterEach, describe, expect, test } from 'vitest';
import { createTodo } from '../src/runtime/tasks/todos.js';
import { bootServer, seedResearchProject } from './helpers.js';
import { testCoordinatorMcpTools } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

describe('oar-coordinator-mcp-query renamed task tools', () => {
  test('omits delete_tasks and delete_todos while keeping archive_tasks, archive_project, and delete_project', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const tools = testCoordinatorMcpTools(s);
    const archiveTasks = tools.find((tool) => tool.name === 'archive_tasks');
    const archiveProject = tools.find((tool) => tool.name === 'archive_project');
    const deleteProject = tools.find((tool) => tool.name === 'delete_project');

    expect(tools.find((tool) => tool.name === 'delete_tasks')).toBeUndefined();
    expect(tools.find((tool) => tool.name === 'delete_todos')).toBeUndefined();
    expect(archiveTasks).toBeDefined();
    expect(archiveProject).toBeDefined();
    expect(deleteProject).toBeDefined();
    expect(deleteProject?.inputSchema.required).toEqual(['projectId']);
  });

  test('archive_tasks archives tasks and brings them back', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const tools = testCoordinatorMcpTools(s);
    const archiveTool = tools.find((tool) => tool.name === 'archive_tasks');

    expect(tools.find((tool) => tool.name === 'archive_todos')).toBeUndefined();
    expect(tools.find((tool) => tool.name === 'unarchive_todos')).toBeUndefined();
    expect(archiveTool).toBeDefined();
    expect(tools.find((tool) => tool.name === 'unarchive_tasks')).toBeUndefined();

    const project = seedResearchProject(s.db, s.team.id);
    const todo = createTodo(
      { db: s.db, hub: s.hub, user: s.user, machineHub: s.machineHub },
      {
        teamId: s.team.id,
        projectId: project.id,
        title: 'Archive rename smoke test',
        spec: '',
        createdBy: s.user.id,
        ownerId: s.user.id,
      },
    );

    await expect(archiveTool?.invoke({})).rejects.toThrow(/archive_tasks/);
    await expect(archiveTool?.invoke({ restore: true })).rejects.toThrow(/archive_tasks/);
    await expect(
      archiveTool?.invoke({ taskIds: [todo.id], restore: true, close: true }),
    ).rejects.toThrow(/restore cannot be combined/);

    const archived = (await archiveTool?.invoke({ taskIds: [todo.id] })) as {
      archived: Array<{ id: string }>;
    };
    expect(archived.archived.map((item) => item.id)).toEqual([todo.id]);

    const unarchived = (await archiveTool?.invoke({ taskIds: [todo.id], restore: true })) as {
      unarchived: Array<{ id: string }>;
    };
    expect(unarchived.unarchived.map((item) => item.id)).toEqual([todo.id]);
  });
});
