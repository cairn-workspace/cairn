import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/runtime/coordinator/oar-coordinator-mcp.js';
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

describe('oar-coordinator-mcp-query memory scope (G05)', () => {
  test('explicit scope="global" or projectId=null/"global"/"" writes/searches team memory even on a project-bound thread', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const proj = seedResearchProject(s.db, s.team.id);
    const writes: Array<string | null | undefined> = [];
    const searches: Array<string | null | undefined> = [];
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      convHub: s.convHub,
      hub: s.hub,
      user: s.user,
      dataDir: s.dataDir,
      teamId: s.team.id,
      sessionId: 'coord-session-scope',
      threadId: null,
      projectId: proj.id,
      attachmentsDir: s.attachmentsDir,
      reposDir: s.reposDir,
      memoryWrite: async (input) => {
        writes.push(input.projectId);
        return { ok: true };
      },
      memorySearch: async (input) => {
        searches.push(input.projectId);
        return { hits: [] };
      },
    });
    const memWrite = tools.find((tool) => tool.name === 'memory_write');
    const memSearch = tools.find((tool) => tool.name === 'memory_search');
    expect(memWrite).toBeDefined();
    expect(memWrite?.description).toContain('scope "global"');
    expect(memWrite?.description).toContain('scope "project"');
    expect(memSearch).toBeDefined();

    await memWrite?.invoke({
      action: 'append',
      scope: 'global',
      content: 'Reply briefly.',
    });
    await memWrite?.invoke({
      action: 'append',
      projectId: null,
      content: 'Global rule 2.',
    });
    await memWrite?.invoke({
      action: 'append',
      projectId: 'global',
      content: 'Global rule 3.',
    });
    await memWrite?.invoke({
      action: 'append',
      projectId: '',
      content: 'Global rule 4.',
    });
    await memWrite?.invoke({
      action: 'append',
      scope: 'project',
      content: 'Repo rule.',
    });
    await memWrite?.invoke({ action: 'append', content: 'Default project rule.' });

    await memSearch?.invoke({ query: 'brief', scope: 'global' });
    await memSearch?.invoke({ query: 'repo', scope: 'project' });

    expect(writes).toEqual([null, null, null, null, proj.id, proj.id]);
    expect(searches).toEqual([null, proj.id]);
  });

  test('list_tasks exposes pending ask_user cards from chief_message (G08)', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const tools = testCoordinatorMcpTools(s);
    const listTool = tools.find((tool) => tool.name === 'list_tasks');
    expect(listTool).toBeDefined();
    expect(listTool?.description).toMatch(/pendingQuestions|pending/i);

    const now = Date.now();
    s.db
      .insert(chief)
      .values({ id: 'chief-g08', userId: s.user.id, teamId: s.team.id, createdAt: now })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'thr-g08',
        teamId: s.team.id,
        chiefId: 'chief-g08',
        userId: s.user.id,
        title: 'Global',
        sessionId: 'sess-g08',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'ask-g08-test',
        threadId: 'thr-g08',
        role: 'assistant',
        content: JSON.stringify({
          kind: 'ask_user_question',
          requestId: 'ask-g08-test',
          status: 'pending',
          questions: [{ header: '缓存清理', question: '是否开启自动清理旧缓存？', options: [] }],
          answers: null,
        }),
        createdAt: now,
      })
      .run();

    const res = (await listTool?.invoke({})) as {
      pendingQuestions?: Array<{ requestId: string; questions: Array<{ question: string }> }>;
    };
    expect(res.pendingQuestions?.map((q) => q.requestId)).toEqual(['ask-g08-test']);
    expect(res.pendingQuestions?.[0]?.questions[0]?.question).toBe('是否开启自动清理旧缓存？');
  });
});
