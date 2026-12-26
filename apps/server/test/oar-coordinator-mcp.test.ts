import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session as sessionTable, todo as todoTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import { createTodo } from '../src/services/tasks/todos.js';
import { bootServer, insertMachine } from './helpers.js';

describe('Coordinator archive_tasks and unarchive_tasks tools', () => {
  const disposables: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  test('exposes archive_tasks and unarchive_tasks and archives/stops/unarchives todos cleanly', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const projRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Archive Test Project' }),
    });
    const proj = (await projRes.json()) as { id: string };
    const t1 = createTodo(
      { db: s.db, hub: s.hub, user: s.user, machineHub: s.machineHub },
      {
        teamId: s.team.id,
        projectId: proj.id,
        title: 'Failed task to archive',
        spec: '',
        createdBy: s.user.id,
        ownerId: s.user.id,
      },
    );
    const t2 = createTodo(
      { db: s.db, hub: s.hub, user: s.user, machineHub: s.machineHub },
      {
        teamId: s.team.id,
        projectId: proj.id,
        title: 'Replacement task',
        spec: '',
        createdBy: s.user.id,
        ownerId: s.user.id,
      },
    );
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: 'sess-archive-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        status: 'active',
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .update(todoTable)
      .set({ latestBuildId: 'sess-archive-1' })
      .where(eq(todoTable.id, t1.id))
      .run();

    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-archive-test',
      threadId: 'chief-archive-test',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    expect(COORDINATOR_CORE_TOOL_NAMES).toEqual(
      expect.arrayContaining(['archive_tasks', 'unarchive_tasks']),
    );
    const archiveTool = tools.find((t) => t.name === 'archive_tasks');
    const unarchiveTool = tools.find((t) => t.name === 'unarchive_tasks');
    expect(archiveTool).toBeDefined();
    expect(unarchiveTool).toBeDefined();

    const archRes = (await archiveTool?.invoke({
      todoIds: [t1.id, 'non-existent-id'],
      supersededBy: t2.id,
    })) as { ok: boolean; archived: Array<{ id: string; title: string }>; missing: string[] };
    expect(archRes.ok).toBe(true);
    expect(archRes.archived.map((item) => item.id)).toEqual([t1.id]);
    expect(archRes.missing).toEqual(['non-existent-id']);

    const archivedRow = s.db.select().from(todoTable).where(eq(todoTable.id, t1.id)).get();
    expect(archivedRow?.archivedAt).not.toBeNull();
    expect(archivedRow?.supersededBy).toBe(t2.id);

    const stoppedSession = s.db
      .select()
      .from(sessionTable)
      .where(eq(sessionTable.id, 'sess-archive-1'))
      .get();
    expect(stoppedSession?.status).not.toBe('active');

    const unarchRes = (await unarchiveTool?.invoke({ todoIds: [t1.id] })) as {
      ok: boolean;
      unarchived: Array<{ id: string }>;
      missing: string[];
    };
    expect(unarchRes.ok).toBe(true);
    expect(unarchRes.unarchived.map((item) => item.id)).toEqual([t1.id]);
    const restoredRow = s.db.select().from(todoTable).where(eq(todoTable.id, t1.id)).get();
    expect(restoredRow?.archivedAt).toBeNull();
  });

  test('limits Tier-1 alwaysLoad Coordinator tools to the core ask/routing/memory/attachment tools', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    insertMachine(s, {
      name: 'macmini-test',
      capabilities: {
        mcpServers: [],
        skills: [],
        machineTools: [
          {
            name: 'click',
            ready: true,
            description: 'Click at coordinates',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    });
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-tier1-test',
      threadId: 'chief-tier1-test',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const alwaysLoaded = tools
      .filter((t) => t.alwaysLoad === true)
      .map((t) => t.name)
      .sort();
    expect(alwaysLoaded).toEqual([
      'ask_user',
      'automations',
      'create_project',
      'dispatch_task',
      'find_thread',
      'get_runtime_info',
      'inspect_task',
      'list_tasks',
      'memory_search',
      'memory_write',
      'read_attachment',
      'read_thread',
      'request_project_code',
      'request_secret',
      'search_history',
      'ship_task',
      'steer_task',
      'stop_task',
    ]);
    for (const deferredName of ['archive_tasks', 'unarchive_tasks', 'list_models']) {
      const tool = tools.find((t) => t.name === deferredName);
      expect(tool).toBeDefined();
      expect(tool?.alwaysLoad).toBe(false);
    }
    expect(tools.some((t) => t.name === 'attach_file' || t.name === 'create_skill')).toBe(false);
    expect(tools.some((t) => t.name.startsWith('machine_'))).toBe(false);
  });
});
