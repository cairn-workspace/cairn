import { chiefAutomationThreadId, createScheduleBodySchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  notification,
  schedule,
  session,
  todo,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  formatRunLimitDuration,
  sweepOverlongAutomationRuns,
} from '../src/services/schedules/automation-run-limit.js';
import { createSchedule, updateSchedule } from '../src/services/schedules/schedules.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
function boot() {
  const s = bootServer();
  servers.push(s);
  return s;
}
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

function seedChiefThread(s: TestServer, id: string): string {
  const now = nowMs();
  const chiefId = `chief-${id}`;
  s.db
    .insert(chief)
    .values({
      id: chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      sessionId: `sess-${id}`,
      sessionOpenedAt: now,
      title: id,
      activeRun: null,
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

describe('issue #7536: automation per-run limit (maxRunMs)', () => {
  test('validates, persists, updates, and clears optional maxRunMs', () => {
    const s = boot();
    const ownerThreadId = seedChiefThread(s, 'ct-limit-owner');

    const futureAt = nowMs() + 600_000;
    expect(
      createScheduleBodySchema.safeParse({
        chiefThreadId: ownerThreadId,
        kind: 'hourly',
        at: futureAt,
        prompt: 'Check status',
        maxRunMs: 500,
      }).success,
    ).toBe(false);

    expect(
      createScheduleBodySchema.safeParse({
        chiefThreadId: ownerThreadId,
        kind: 'hourly',
        at: futureAt,
        prompt: 'Check status',
        maxRunMs: 300_000,
      }).success,
    ).toBe(true);

    const created = createSchedule(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        chiefThreadId: ownerThreadId,
        kind: 'hourly',
        at: nowMs() + 600_000,
        prompt: 'Summarize inbox',
        createdBy: s.user.id,
        maxRunMs: 120_000,
      },
    );
    expect(created.maxRunMs).toBe(120_000);

    const updated = updateSchedule({ db: s.db, hub: s.hub }, created.id, {
      teamId: s.team.id,
      kind: 'hourly',
      at: futureAt,
      maxRunMs: 300_000,
    });
    expect(updated?.record.maxRunMs).toBe(300_000);

    const cleared = updateSchedule({ db: s.db, hub: s.hub }, created.id, {
      teamId: s.team.id,
      kind: 'hourly',
      at: futureAt,
      maxRunMs: null,
    });
    expect(cleared?.record.maxRunMs).toBeNull();
  });

  test('stops over-limit coordinator automation, keeps partial work, notifies owner once, and respects host sleep', () => {
    const s = boot();
    const ownerThreadId = seedChiefThread(s, 'ct-limit-coord-owner');
    const reportThreadId = seedChiefThread(s, 'ct-limit-coord-report');
    const startAt = nowMs() - 180_000;

    const created = createSchedule(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        chiefThreadId: ownerThreadId,
        reportThreadId,
        kind: 'hourly',
        at: nowMs() + 600_000,
        prompt: 'Audit open PRs',
        createdBy: s.user.id,
        maxRunMs: 60_000,
      },
    );

    const runThreadId = chiefAutomationThreadId(created.id);
    seedChiefThread(s, runThreadId);
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'thinking' } })
      .where(eq(chiefThread.id, runThreadId))
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'ci-limit-1',
        threadId: runThreadId,
        stepId: 'ci-limit-1',
        kind: 'initial',
        ownerMessageIds: [],
        content: 'Audit open PRs',
        state: 'pending',
        createdAt: startAt,
      })
      .run();
    s.db
      .insert(chiefMessage)
      .values({
        id: 'cmsg-partial-1',
        threadId: runThreadId,
        role: 'assistant',
        content: 'Reviewed 3 of 5 PRs so far.',
        createdAt: startAt + 20_000,
      })
      .run();
    s.db
      .update(schedule)
      .set({
        lastRunAt: startAt,
        lastRunStatus: 'started',
        lastRunStepId: 'ci-limit-1',
      })
      .where(eq(schedule.id, created.id))
      .run();

    const stoppedWhileAsleep = sweepOverlongAutomationRuns(
      { db: s.db, hub: s.hub, user: s.user },
      startAt + 180_000,
      () => 150_000,
    );
    expect(stoppedWhileAsleep).toBe(0);

    const stoppedCount = sweepOverlongAutomationRuns(
      { db: s.db, hub: s.hub, user: s.user },
      startAt + 180_000,
      () => 0,
    );
    expect(stoppedCount).toBe(1);

    const rowAfter = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(rowAfter?.lastRunStatus).toBe('stopped_limit');
    expect(rowAfter?.lastRunError).toContain('1m');

    const keptPartial = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.id, 'cmsg-partial-1'))
      .get();
    expect(keptPartial?.content).toBe('Reviewed 3 of 5 PRs so far.');

    const threadAfter = s.db
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, runThreadId))
      .get();
    expect(threadAfter?.activeRun).toBeNull();

    const inputAfter = s.db
      .select({ state: coordinatorInput.state })
      .from(coordinatorInput)
      .where(eq(coordinatorInput.id, 'ci-limit-1'))
      .get();
    expect(inputAfter?.state).toBe('released');

    const notifs = s.db
      .select()
      .from(notification)
      .where(eq(notification.entityId, reportThreadId))
      .all();
    expect(notifs.length).toBe(1);
    expect(notifs[0]?.notice?.parts[0]?.reason).toBe('schedule_run_limit_reached');
    expect(notifs[0]?.snippet).toContain('Reviewed 3 of 5 PRs so far.');

    const secondPass = sweepOverlongAutomationRuns(
      { db: s.db, hub: s.hub, user: s.user },
      startAt + 240_000,
      () => 0,
    );
    expect(secondPass).toBe(0);
  });

  test('stops over-limit task worker automation and notifies owner', () => {
    const s = boot();
    const startAt = nowMs() - 120_000;
    const todoId = 'todo-limit-1';
    s.db
      .insert(todo)
      .values({
        id: todoId,
        teamId: s.team.id,
        seqNum: 1,
        title: 'Nightly cleanup',
        phase: 'todo',
        latestBuildId: 'sess-limit-worker-1',
        phaseAt: startAt,
        createdBy: s.user.id,
      })
      .run();
    s.db
      .insert(session)
      .values({
        id: 'sess-limit-worker-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        machineId: null,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: startAt,
        updatedAt: startAt,
      })
      .run();

    const created = createSchedule(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        todoId,
        kind: 'hourly',
        at: nowMs() + 600_000,
        prompt: 'Run nightly cleanup',
        createdBy: s.user.id,
        maxRunMs: 60_000,
      },
    );
    s.db
      .update(schedule)
      .set({
        lastRunAt: startAt,
        lastRunStatus: 'started',
        lastRunStepId: 'sess-limit-worker-1',
      })
      .where(eq(schedule.id, created.id))
      .run();

    const stoppedCount = sweepOverlongAutomationRuns(
      { db: s.db, hub: s.hub, user: s.user },
      startAt + 120_000,
      () => 0,
    );
    expect(stoppedCount).toBe(1);

    const rowAfter = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(rowAfter?.lastRunStatus).toBe('stopped_limit');

    const sessAfter = s.db
      .select()
      .from(session)
      .where(eq(session.id, 'sess-limit-worker-1'))
      .get();
    expect(sessAfter?.status).not.toBe('active');

    const notifs = s.db.select().from(notification).where(eq(notification.entityId, todoId)).all();
    expect(notifs.length).toBe(1);
    expect(notifs[0]?.notice?.parts[0]?.reason).toBe('schedule_run_limit_reached');
  });

  test('formats exact and composite run limit durations without trailing zero units', () => {
    expect(formatRunLimitDuration(45_000)).toBe('45s');
    expect(formatRunLimitDuration(60_000)).toBe('1m');
    expect(formatRunLimitDuration(90_000)).toBe('1m 30s');
    expect(formatRunLimitDuration(3_600_000)).toBe('1h');
    expect(formatRunLimitDuration(5_400_000)).toBe('1h 30m');
  });

  test('stops worker session resolved via lastRunStepId even when todo latestBuildId is null', () => {
    const s = boot();
    const startAt = nowMs() - 120_000;
    const todoId = 'todo-limit-step-only';
    s.db
      .insert(todo)
      .values({
        id: todoId,
        teamId: s.team.id,
        seqNum: 2,
        title: 'Step-linked cleanup',
        phase: 'todo',
        latestBuildId: null,
        phaseAt: startAt,
        createdBy: s.user.id,
      })
      .run();
    s.db
      .insert(session)
      .values({
        id: 'sess-limit-step-only',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'codex',
        machineId: null,
        status: 'active',
        runEpoch: 1,
        epochCursors: {},
        createdAt: startAt,
        updatedAt: startAt,
      })
      .run();

    const created = createSchedule(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        todoId,
        kind: 'hourly',
        at: nowMs() + 600_000,
        prompt: 'Run step-linked cleanup',
        createdBy: s.user.id,
        maxRunMs: 60_000,
      },
    );
    s.db
      .update(schedule)
      .set({
        lastRunAt: startAt,
        lastRunStatus: 'started',
        lastRunStepId: 'sess-limit-step-only',
      })
      .where(eq(schedule.id, created.id))
      .run();

    const stoppedCount = sweepOverlongAutomationRuns(
      { db: s.db, hub: s.hub, user: s.user },
      startAt + 120_000,
      () => 0,
    );
    expect(stoppedCount).toBe(1);

    const sessAfter = s.db
      .select()
      .from(session)
      .where(eq(session.id, 'sess-limit-step-only'))
      .get();
    expect(sessAfter?.status).not.toBe('active');
  });

  test('settles activeRun on an over-limit coordinator thread even without pending coordinatorInput steps', () => {
    const s = boot();
    const ownerThreadId = seedChiefThread(s, 'ct-limit-active-run-only');
    const startAt = nowMs() - 180_000;

    const created = createSchedule(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        chiefThreadId: ownerThreadId,
        kind: 'hourly',
        at: nowMs() + 600_000,
        prompt: 'Check status',
        createdBy: s.user.id,
        maxRunMs: 60_000,
      },
    );

    const runThreadId = chiefAutomationThreadId(created.id);
    seedChiefThread(s, runThreadId);
    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'thinking' } })
      .where(eq(chiefThread.id, runThreadId))
      .run();
    s.db
      .update(schedule)
      .set({
        lastRunAt: startAt,
        lastRunStatus: 'started',
      })
      .where(eq(schedule.id, created.id))
      .run();

    const stoppedCount = sweepOverlongAutomationRuns(
      { db: s.db, hub: s.hub, user: s.user },
      startAt + 180_000,
      () => 0,
    );
    expect(stoppedCount).toBe(1);

    const threadAfter = s.db
      .select({ activeRun: chiefThread.activeRun })
      .from(chiefThread)
      .where(eq(chiefThread.id, runThreadId))
      .get();
    expect(threadAfter?.activeRun).toBeNull();
  });
});
