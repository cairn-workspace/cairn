import type { TaskRequest } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { session as sessionTable, todo as todoTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes-oar-streams.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
  enrichWorkerPromptWithOwnerRequest,
} from '../src/services/oar-coordinator-mcp.js';
import { createTodo } from '../src/services/todos.js';
import { bootServer } from './helpers.js';

function makeRequest(texts: string[]): TaskRequest {
  return {
    segments: texts.map((text, index) => ({
      author: 'owner',
      sourceRef: null,
      text,
      source: { kind: 'chat', threadId: 'chief-1', messageId: `m-${index}`, span: 'whole' },
    })),
    siblings: [],
    difficulty: null,
    titleSource: 'coordinator',
    titleSourceRef: null,
  };
}

describe('enrichWorkerPromptWithOwnerRequest', () => {
  test('appends non-empty verbatim owner segments missing from the Coordinator prompt', () => {
    const out = enrichWorkerPromptWithOwnerRequest(
      'Paraphrased task instructions.',
      makeRequest(['  ', 'Fix the task-shipping helper for multi-spec E2E.']),
    );
    expect(out).toBe(
      'Paraphrased task instructions.\n\nOriginal owner request (verbatim):\nFix the task-shipping helper for multi-spec E2E.',
    );
  });

  test('returns prompt unchanged when request is undefined or already verbatim in prompt', () => {
    expect(enrichWorkerPromptWithOwnerRequest('Keep as-is.', undefined)).toBe('Keep as-is.');
    expect(
      enrichWorkerPromptWithOwnerRequest(
        'Fix the typo in README.md.',
        makeRequest(['Fix the typo in README.md.']),
      ),
    ).toBe('Fix the typo in README.md.');
  });
});

describe('Coordinator archive_todos and unarchive_todos tools', () => {
  const disposables: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  test('exposes archive_todos and unarchive_todos and archives/stops/unarchives todos cleanly', async () => {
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
      expect.arrayContaining(['archive_todos', 'unarchive_todos']),
    );
    const archiveTool = tools.find((t) => t.name === 'archive_todos');
    const unarchiveTool = tools.find((t) => t.name === 'unarchive_todos');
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
});
