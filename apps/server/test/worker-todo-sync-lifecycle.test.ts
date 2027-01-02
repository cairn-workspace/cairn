import { join } from 'node:path';
import { GIT_RECEIPT_STREAM_TYPE } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import fc from 'fast-check';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, session, todo as todoTable } from '../src/db/schema.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { deliveryFact } from '../src/runtime/coordinator/delivery-fact.js';
import { renderWakeState, wakeStateToken } from '../src/runtime/coordinator/wake-state.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import {
  markReconciledWorkerTodoFailed,
  reconcileOpeningWorkerSessions,
  syncOarWorkerTodoStatus,
} from '../src/runtime/oar/worker-todo-sync-lifecycle.js';
import {
  gitReceiptHasChanges,
  hasUnmergedRepoChanges,
  reconcileLandedWaitingMergeTodos,
} from '../src/runtime/oar/worker-todo-sync-state.js';
import { ownershipOf, sectionOf } from '../src/system/owner-state.js';
import { bootServer, seedResearchProject, type TestServer } from './helpers.js';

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
    const project = seedResearchProject(s.db, s.team.id);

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
    const project = seedResearchProject(s.db, s.team.id);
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
    const project = seedResearchProject(s.db, s.team.id);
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

  test('settles zero-file commits out of waiting_merge and reconciles stuck rows while protecting errors and siblings', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const project = seedResearchProject(s.db, s.team.id);
    const threadId = 'thread-zero-file';
    seedThread(s, threadId);
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'oar-streams') });
    const deps = { db: s.db, hub: s.hub, user: s.user, store };
    const now = Date.now();
    const sha = 'b'.repeat(40);
    const seedRow = (
      id: string,
      phase: 'building' | 'waiting_merge',
      hasChanges: boolean,
      seqNum: number,
    ) => {
      s.db
        .insert(session)
        .values({
          id: `sess-${id}`,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'codex',
          status: 'active',
          parentChiefThreadId: threadId,
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        })
        .run();
      s.db
        .insert(todoTable)
        .values({
          id: `todo-${id}`,
          teamId: s.team.id,
          projectId: project.id,
          title: `Task ${id}`,
          spec: '',
          phase,
          phaseAt: now,
          hasChanges,
          seqNum,
          latestBuildId: `sess-${id}`,
        })
        .run();
    };
    const pushReceipt = async (id: string, payload: Record<string, unknown>) => {
      await store.append({
        sessionId: `sess-${id}`,
        runEpoch: 1,
        records: [
          {
            oarSeq: 0,
            at: now,
            kind: 'tool',
            payload: {
              type: GIT_RECEIPT_STREAM_TYPE,
              output: { branch: `cairn/task-sess-${id}`, headSha: sha, ...payload },
            },
          },
        ],
      });
      s.db
        .update(session)
        .set({ status: 'completed' })
        .where(eq(session.id, `sess-${id}`))
        .run();
    };
    seedRow('empty-live', 'building', true, 10);
    await pushReceipt('empty-live', { ahead: 1, files: [], pushed: false, reason: 'no_changes' });
    const syncedEmpty = await syncOarWorkerTodoStatus(
      deps,
      { id: 'sess-empty-live', teamId: s.team.id, kind: 'worker', parentChiefThreadId: threadId },
      'completed',
    );
    expect(syncedEmpty?.phase).toBe('building');
    expect(syncedEmpty?.hasChanges).toBe(false);

    seedRow('stuck-legacy', 'waiting_merge', true, 11);
    await pushReceipt('stuck-legacy', { ahead: 2, files: [], pushed: true, reason: null });
    seedRow('sibling-real', 'waiting_merge', true, 12);
    await pushReceipt('sibling-real', {
      ahead: 1,
      files: ['src/real.ts'],
      pushed: true,
      reason: null,
    });
    seedRow('protected-unavail', 'waiting_merge', true, 13);
    await pushReceipt('protected-unavail', {
      ahead: 1,
      files: [],
      pushed: true,
      reason: null,
      detail: 'file list unavailable: git diff failed',
    });
    seedRow('protected-commit-fail', 'waiting_merge', true, 14);
    await pushReceipt('protected-commit-fail', {
      ahead: 1,
      files: [],
      pushed: false,
      reason: 'commit_failed',
      detail: 'auto-commit failed: hook rejected',
    });

    expect(reconcileLandedWaitingMergeTodos({ db: s.db, store: store, teamId: s.team.id })).toBe(1);
    const readRow = (id: string) =>
      s.db
        .select({ phase: todoTable.phase, hasChanges: todoTable.hasChanges })
        .from(todoTable)
        .where(eq(todoTable.id, `todo-${id}`))
        .get();
    expect(readRow('stuck-legacy')).toEqual({ phase: 'done', hasChanges: false });
    expect(readRow('sibling-real')).toEqual({ phase: 'waiting_merge', hasChanges: true });
    expect(readRow('protected-unavail')).toEqual({ phase: 'waiting_merge', hasChanges: true });
    expect(readRow('protected-commit-fail')).toEqual({ phase: 'waiting_merge', hasChanges: true });

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 3 }),
        fc.integer({ min: 0, max: 2 }),
        fc.boolean(),
        fc.boolean(),
        (ahead, filesCount, commitFailed, fileListUnavailable) => {
          fc.pre(
            (ahead > 0 || filesCount === 0) &&
              !(filesCount > 0 && fileListUnavailable) &&
              !(ahead === 0 && fileListUnavailable),
          );
          const files = Array.from({ length: filesCount }, (_, i) => `f${i}.ts`);
          const reason = commitFailed
            ? ('commit_failed' as const)
            : ahead === 0 || (filesCount === 0 && !fileListUnavailable)
              ? ('no_changes' as const)
              : null;
          const detail = fileListUnavailable
            ? 'file list unavailable: err'
            : commitFailed
              ? 'auto-commit failed: err'
              : undefined;
          const receipt = {
            branch: 'cairn/task-prop',
            headSha: sha,
            ahead,
            files,
            pushed: filesCount > 0,
            reason,
            ...(detail !== undefined ? { detail } : {}),
          };
          const expected = filesCount > 0 || (ahead > 0 && (commitFailed || fileListUnavailable));
          expect(gitReceiptHasChanges(receipt)).toBe(expected);
          expect(
            hasUnmergedRepoChanges({
              latestReceipt: { receipt, at: now },
              settledShip: null,
              hasRecordedChanges: true,
              baseBranch: 'main',
            }),
          ).toBe(expected || commitFailed || fileListUnavailable);
          expect(
            deliveryFact({
              db: s.db,
              projectId: project.id,
              sessionId: 'sess-prop',
              ship: null,
              receipt,
              hasChanges: expected,
            }).noChange === true,
          ).toBe(!expected);
        },
      ),
      { numRuns: 32 },
    );
  });

  test('syncOarWorkerTodoStatus preserves waiting_merge todo across all cold worker process statuses', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'oar-streams') });
    const threadId = 'thread-sync-cold-waiting-merge';
    seedThread(s, threadId);
    const deps = {
      db: s.db,
      store,
      hub: s.hub,
      user: s.user,
      machineHub: s.machineHub,
      convHub: s.convHub,
    };
    const now = Date.now();
    const project = seedResearchProject(s.db, s.team.id);

    for (const [idx, coldStatus] of (
      ['disposed', 'interrupted', 'failed', 'rate_limited'] as const
    ).entries()) {
      const sessionId = `sess-cold-${coldStatus}`;
      const todoId = `todo-cold-${coldStatus}`;
      s.db
        .insert(session)
        .values({
          id: sessionId,
          teamId: s.team.id,
          kind: 'worker',
          runtime: 'codex',
          status: coldStatus,
          parentChiefThreadId: threadId,
          epochCursors: {},
          createdAt: now,
          updatedAt: now,
        })
        .run();
      s.db
        .insert(todoTable)
        .values({
          id: todoId,
          teamId: s.team.id,
          projectId: project.id,
          title: `Waiting merge ${coldStatus}`,
          spec: '',
          phase: 'waiting_merge',
          phaseAt: now,
          seqNum: idx + 1,
          hasChanges: true,
          latestBuildId: sessionId,
        })
        .run();

      const res = await syncOarWorkerTodoStatus(
        deps,
        { id: sessionId, teamId: s.team.id, kind: 'worker' },
        coldStatus,
        { fromStatus: 'running' },
      );
      expect(res?.phase).toBe('waiting_merge');
      expect(res?.v).toBe(1);
      expect(s.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get()?.phase).toBe(
        'waiting_merge',
      );
    }
  });

  test('a finished lookup keeps its result for the user until they settle it, and idle disposal never flips it to stopped (#8959, #9237)', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'oar-streams') });
    const threadId = 'thread-lookup-8959';
    seedThread(s, threadId);
    const deps = {
      db: s.db,
      store,
      hub: s.hub,
      user: s.user,
      machineHub: s.machineHub,
      convHub: s.convHub,
    };
    const now = Date.now();
    const project = seedResearchProject(s.db, s.team.id);

    s.db
      .insert(session)
      .values({
        id: 'sess-lookup-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'completed',
        parentChiefThreadId: threadId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-lookup-1',
        teamId: s.team.id,
        projectId: project.id,
        title: 'Read-only lookup task',
        spec: 'Inspect state',
        mode: 'lookup',
        phase: 'building',
        phaseAt: now,
        seqNum: 1,
        hasChanges: false,
        latestBuildId: 'sess-lookup-1',
      })
      .run();

    const doneRec = await syncOarWorkerTodoStatus(
      deps,
      { id: 'sess-lookup-1', teamId: s.team.id, kind: 'worker', parentChiefThreadId: threadId },
      'completed',
      { fromStatus: 'active' },
    );
    expect(doneRec?.phase).toBe('needs_input');
    const rested = s.db.select().from(todoTable).where(eq(todoTable.id, 'todo-lookup-1')).get();
    if (rested === undefined) throw new Error('the lookup row is missing');
    expect(ownershipOf(s.db, rested)).toMatchObject({ owner: 'owner', reason: 'result' });
    const wake = renderWakeState(
      s.db,
      `${wakeStateToken('headline-worker', rested.id)} ${wakeStateToken('closing', rested.id)}`,
    );
    expect(wake).toContain('its result is ready');
    expect(wake).toContain('archive_tasks');
    expect(wake).not.toContain('ask_user');

    const afterDispose = await syncOarWorkerTodoStatus(
      deps,
      { id: 'sess-lookup-1', teamId: s.team.id, kind: 'worker', parentChiefThreadId: threadId },
      'disposed',
      { fromStatus: 'warm_idle' },
    );
    expect(afterDispose?.phase).toBe('needs_input');

    s.db
      .insert(session)
      .values({
        id: 'sess-exec-idle',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'disposed',
        parentChiefThreadId: threadId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: 'todo-exec-idle',
        teamId: s.team.id,
        projectId: project.id,
        title: 'Completed execute waiting wake',
        spec: '',
        mode: 'execute',
        phase: 'building',
        phaseAt: now,
        seqNum: 2,
        hasChanges: false,
        latestBuildId: 'sess-exec-idle',
      })
      .run();

    const afterWarmDispose = await syncOarWorkerTodoStatus(
      deps,
      { id: 'sess-exec-idle', teamId: s.team.id, kind: 'worker', parentChiefThreadId: threadId },
      'disposed',
      { fromStatus: 'warm_idle' },
    );
    expect(afterWarmDispose?.phase).toBe('building');
    expect(sectionOf({ phase: 'stopped', phaseAt: now, archivedAt: null }, null, now)).toBe(
      'stopped',
    );
    expect(sectionOf({ phase: 'done', phaseAt: now, archivedAt: null }, null, now)).toBe(
      'resolved',
    );
  });

  test('syncOarWorkerTodoStatus transitions a woken stopped todo out of stopped on completion and preserves building across warm_idle disposal (#9014)', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const store = new OarStreamStore({ db: s.db, streamsDir: join(s.dataDir, 'oar-streams') });
    const threadId = 'thread-sync-woken-stopped';
    seedThread(s, threadId);
    const deps = {
      db: s.db,
      store,
      hub: s.hub,
      user: s.user,
      machineHub: s.machineHub,
      convHub: s.convHub,
    };
    const now = Date.now();
    const project = seedResearchProject(s.db, s.team.id);

    const directSessionId = 'sess-woken-stopped-direct';
    const directTodoId = 'todo-woken-stopped-direct';
    s.db
      .insert(session)
      .values({
        id: directSessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'completed',
        parentChiefThreadId: threadId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: directTodoId,
        teamId: s.team.id,
        projectId: project.id,
        title: 'Woken stopped direct completion',
        spec: '',
        phase: 'stopped',
        phaseAt: now,
        seqNum: 10,
        hasChanges: false,
        latestBuildId: directSessionId,
      })
      .run();

    const directRes = await syncOarWorkerTodoStatus(
      deps,
      {
        id: directSessionId,
        teamId: s.team.id,
        kind: 'worker',
        parentChiefThreadId: threadId,
      },
      'completed',
      { fromStatus: 'disposed' },
    );
    expect(directRes?.phase).toBe('done');
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, directTodoId)).get()?.phase).toBe(
      'done',
    );

    const warmSessionId = 'sess-woken-warm-dispose';
    const warmTodoId = 'todo-woken-warm-dispose';
    s.db
      .insert(session)
      .values({
        id: warmSessionId,
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        status: 'disposed',
        parentChiefThreadId: threadId,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(todoTable)
      .values({
        id: warmTodoId,
        teamId: s.team.id,
        projectId: project.id,
        title: 'Building todo survives warm_idle disposal',
        spec: '',
        phase: 'building',
        phaseAt: now,
        seqNum: 11,
        hasChanges: false,
        latestBuildId: warmSessionId,
      })
      .run();

    const warmRes = await syncOarWorkerTodoStatus(
      deps,
      {
        id: warmSessionId,
        teamId: s.team.id,
        kind: 'worker',
        parentChiefThreadId: threadId,
      },
      'disposed',
      { fromStatus: 'warm_idle' },
    );
    expect(warmRes?.phase).toBe('building');
    expect(s.db.select().from(todoTable).where(eq(todoTable.id, warmTodoId)).get()?.phase).toBe(
      'building',
    );
  });
});
