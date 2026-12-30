import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { helperReport, oarSessionFollowup, session, todo } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  stopActiveStepsForArchive,
  stopOarWorker,
  stopProjectWorkerSessions,
} from '../src/runtime/tasks/build-stop.js';
import { createTodo } from '../src/runtime/tasks/todos.js';
import { recordHelperReport } from '../src/services/oar/hierarchical-workers.js';
import { projectRunningWork } from '../src/state/projects/project-validation.js';
import { createProject, deleteProject } from '../src/state/projects/projects.js';
import { bootServer, insertMachine } from './helpers.js';

function seedSession(
  s: ReturnType<typeof bootServer>,
  input: {
    id: string;
    kind: 'worker' | 'helper';
    machineId: string;
    projectId: string | null;
    parentSessionId?: string | null;
    status: 'active' | 'warm_idle' | 'completed' | 'opening' | 'stopping';
    queuedAt?: number | null;
  },
) {
  const now = nowMs();
  s.db
    .insert(session)
    .values({
      id: input.id,
      teamId: s.team.id,
      kind: input.kind,
      runtime: 'claude',
      runtimeSessionId: null,
      machineId: input.machineId,
      projectId: input.projectId,
      parentSessionId: input.parentSessionId ?? null,
      workspaceMode: input.kind === 'helper' ? 'shared' : null,
      sharedWrite: false,
      queuedAt: input.queuedAt ?? null,
      status: input.status,
      runEpoch: 1,
      nextGlobalSeq: 1,
      epochCursors: {},
      checkpointEveryRecords: 1000,
      disposeAfterIdleMs: null,
      dispatchLossCount: 0,
      createdAt: now,
      updatedAt: now,
      closedAt: input.status === 'completed' ? now : null,
      ship: null,
    })
    .run();
}

describe('OAR helper cascade cleanup on worker stop, task archive, and project archive/delete', () => {
  test('stopOarWorker cascade-stops child helpers, cancels their followups, suppresses pending reports, and promotes queued helpers', () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'runner-helper-stop' });
    seedSession(s, {
      id: 'w-parent',
      kind: 'worker',
      machineId,
      projectId: null,
      status: 'active',
    });
    seedSession(s, {
      id: 'h-child',
      kind: 'helper',
      machineId,
      projectId: null,
      parentSessionId: 'w-parent',
      status: 'active',
    });
    seedSession(s, { id: 'w-other', kind: 'worker', machineId, projectId: null, status: 'active' });
    seedSession(s, {
      id: 'h-queued',
      kind: 'helper',
      machineId,
      projectId: null,
      parentSessionId: 'w-other',
      status: 'opening',
      queuedAt: nowMs(),
    });
    s.db
      .insert(oarSessionFollowup)
      .values({
        id: 'f-helper-1',
        sessionId: 'h-child',
        teamId: s.team.id,
        machineId,
        clientMessageId: 'cm-helper-1',
        text: 'pending followup for helper',
        state: 'queued_offline',
        targetEpoch: null,
        userRecordEmitted: 0,
        failureStreak: 0,
        failureCause: null,
        createdAt: nowMs(),
        updatedAt: nowMs(),
      })
      .run();
    recordHelperReport(s.db, {
      teamId: s.team.id,
      helperSessionId: 'h-child',
      parentSessionId: 'w-parent',
      turn: 1,
      outcome: 'completed',
      summary: 'done',
    });

    stopOarWorker(
      { db: s.db, convHub: s.convHub, machineHub: s.machineHub },
      { id: 'w-parent', machineId, status: 'active', runEpoch: 1 },
      'Stopped by test',
    );

    const child = s.db.select().from(session).where(eq(session.id, 'h-child')).get();
    expect(child?.status).toBe('interrupted');
    expect(
      s.db
        .select()
        .from(oarSessionFollowup)
        .where(eq(oarSessionFollowup.sessionId, 'h-child'))
        .all(),
    ).toHaveLength(0);
    const reports = s.db
      .select()
      .from(helperReport)
      .where(eq(helperReport.parentSessionId, 'w-parent'))
      .all();
    expect(reports[0]?.deliveryState).toBe('undelivered_parent_stopped');
    const promoted = s.db.select().from(session).where(eq(session.id, 'h-queued')).get();
    expect(promoted?.queuedAt).toBeNull();
  });

  test('stopActiveStepsForArchive on a warm_idle worker disposes it and cascade-stops its child helpers', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'runner-archive-warm' });
    const proj = await createProject(
      { db: s.db, reposDir: s.ctx.reposDir, dataDir: s.ctx.dataDir },
      { teamId: s.team.id, name: 'proj-warm' },
    );
    const task = createTodo(s.svc, {
      teamId: s.team.id,
      projectId: proj.id,
      title: 'Warm task with helper',
      spec: 'do work',
      createdBy: s.user.id,
      ownerId: s.user.id,
    });
    seedSession(s, {
      id: 'w-warm',
      kind: 'worker',
      machineId,
      projectId: proj.id,
      status: 'warm_idle',
    });
    seedSession(s, {
      id: 'h-warm-child',
      kind: 'helper',
      machineId,
      projectId: proj.id,
      parentSessionId: 'w-warm',
      status: 'active',
    });
    s.db
      .update(todo)
      .set({ latestBuildId: 'w-warm', phase: 'needs_input' })
      .where(eq(todo.id, task.id))
      .run();

    stopActiveStepsForArchive(
      { db: s.db, hub: s.hub, convHub: s.convHub, user: s.user, machineHub: s.machineHub },
      task.id,
      { actor: 'person', reason: 'Archived by test' },
    );

    expect(s.db.select().from(session).where(eq(session.id, 'w-warm')).get()?.status).toBe(
      'disposed',
    );
    expect(s.db.select().from(session).where(eq(session.id, 'h-warm-child')).get()?.status).toBe(
      'interrupted',
    );
  });

  test('stopProjectWorkerSessions settles orphaned live helpers and projectRunningWork blocks deleting a project with a live helper', async () => {
    const s = bootServer();
    const machineId = insertMachine(s, { name: 'runner-proj-helper' });
    const proj = await createProject(
      { db: s.db, reposDir: s.ctx.reposDir, dataDir: s.ctx.dataDir },
      { teamId: s.team.id, name: 'proj-helper-cascade' },
    );
    seedSession(s, {
      id: 'w-done',
      kind: 'worker',
      machineId,
      projectId: proj.id,
      status: 'completed',
    });
    seedSession(s, {
      id: 'h-orphan',
      kind: 'helper',
      machineId,
      projectId: proj.id,
      parentSessionId: 'w-done',
      status: 'active',
    });

    expect(projectRunningWork(s.db, proj.id)).toEqual(['oar-session h-orphan active']);
    expect(() =>
      deleteProject({ db: s.db, reposDir: s.ctx.reposDir, dataDir: s.ctx.dataDir }, proj.id),
    ).toThrow(/cannot delete project while work is running/);

    stopProjectWorkerSessions(
      { db: s.db, hub: s.hub, convHub: s.convHub, machineHub: s.machineHub },
      s.team.id,
      proj.id,
    );

    expect(s.db.select().from(session).where(eq(session.id, 'h-orphan')).get()?.status).toBe(
      'interrupted',
    );
    expect(projectRunningWork(s.db, proj.id)).toEqual([]);
  });
});
