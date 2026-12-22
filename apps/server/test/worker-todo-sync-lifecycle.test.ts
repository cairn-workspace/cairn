import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, session, todo as todoTable } from '../src/db/schema.js';
import { ensureChief } from '../src/services/coordinator/coordinator-store.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import {
  markReconciledWorkerTodoFailed,
  reconcileOpeningWorkerSessions,
  syncOarWorkerTodoStatus,
} from '../src/services/oar/worker-todo-sync-lifecycle.js';
import { ensureResearchProject } from '../src/services/projects/projects.js';
import { bootServer, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function seedThread(s: TestServer, threadId: string): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

describe('worker-todo-sync-lifecycle', () => {
  test('markReconciledWorkerTodoFailed marks active todo failed and skips ended or unlinked todos', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const now = Date.now();
    const project = ensureResearchProject(s.db, s.team.id);

    markReconciledWorkerTodoFailed({ db: s.db, hub: s.hub }, 'missing-session');

    s.db
      .insert(todoTable)
      .values({
        id: 'todo-reconcile-fail',
        teamId: s.team.id,
        projectId: project.id,
        title: 'Task to fail',
        spec: '',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: 'sess-reconcile-fail',
      })
      .run();

    markReconciledWorkerTodoFailed({ db: s.db, hub: s.hub }, 'sess-reconcile-fail');
    const failedRow = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, 'todo-reconcile-fail'))
      .get();
    expect(failedRow?.phase).toBe('failed');
    expect(failedRow?.v).toBe(2);

    // Calling again on already-failed todo is a no-op
    markReconciledWorkerTodoFailed({ db: s.db, hub: s.hub }, 'sess-reconcile-fail');
    const stillFailed = s.db
      .select()
      .from(todoTable)
      .where(eq(todoTable.id, 'todo-reconcile-fail'))
      .get();
    expect(stillFailed?.v).toBe(2);
  });

  test('reconcileOpeningWorkerSessions fails timed-out opening worker sessions and linked todos', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'oar-streams') });
    const project = ensureResearchProject(s.db, s.team.id);
    const staleAt = Date.now() - 10 * 60 * 1000;

    s.db
      .insert(session)
      .values({
        id: 'sess-opening-stale',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'opening',
        epochCursors: {},
        createdAt: staleAt,
        updatedAt: staleAt,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-opening-stale',
        teamId: s.team.id,
        projectId: project.id,
        title: 'Opening stuck task',
        spec: '',
        phase: 'building',
        phaseAt: staleAt,
        seqNum: 1,
        latestBuildId: 'sess-opening-stale',
      })
      .run();

    reconcileOpeningWorkerSessions(
      {
        db: s.db,
        store,
        teamId: s.team.id,
        secretBox: s.secretBox,
        machineHub: s.machineHub,
        hub: s.hub,
      },
      {},
    );

    expect(
      s.db.select().from(session).where(eq(session.id, 'sess-opening-stale')).get()?.status,
    ).toBe('failed');
    expect(
      s.db.select().from(todoTable).where(eq(todoTable.id, 'todo-opening-stale')).get()?.phase,
    ).toBe('failed');
  });

  test('syncOarWorkerTodoStatus skips non-worker/unlinked sessions and transitions linked todo to failed', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'oar-streams') });
    const threadId = 'thread-sync-lifecycle';
    seedThread(s, threadId);
    const deps = {
      db: s.db,
      store,
      hub: s.hub,
      user: s.user,
      machineHub: s.machineHub,
      convHub: s.convHub,
    };

    expect(
      await syncOarWorkerTodoStatus(
        deps,
        { id: 'coord-1', teamId: s.team.id, kind: 'coordinator' },
        'failed',
      ),
    ).toBeNull();

    expect(
      await syncOarWorkerTodoStatus(
        deps,
        { id: 'sess-no-todo', teamId: s.team.id, kind: 'worker' },
        'failed',
      ),
    ).toBeNull();

    const now = Date.now();
    const project = ensureResearchProject(s.db, s.team.id);
    s.db
      .insert(session)
      .values({
        id: 'sess-sync-fail',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'failed',
        parentChiefThreadId: threadId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-sync-fail',
        teamId: s.team.id,
        projectId: project.id,
        title: 'Sync fail task',
        spec: '',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        latestBuildId: 'sess-sync-fail',
      })
      .run();

    const synced = await syncOarWorkerTodoStatus(
      deps,
      { id: 'sess-sync-fail', teamId: s.team.id, kind: 'worker', parentChiefThreadId: threadId },
      'failed',
    );
    expect(synced?.phase).toBe('failed');
  });
});
