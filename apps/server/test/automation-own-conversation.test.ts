import {
  chiefAutomationThreadId,
  isChiefAutomationThreadId,
  isChiefSideThreadId,
  scheduleIdFromAutomationThreadId,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefMessage, chiefThread, coordinatorInput, schedule } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  consumeCoordinatorInput,
  inputRequestId,
} from '../src/services/coordinator/coordinator-inputs.js';
import { settleChiefActiveRun } from '../src/services/coordinator/coordinator-turns.js';
import { listChiefThreads } from '../src/services/coordinator/service.js';
import { relayAutomationResultToTarget } from '../src/services/schedules/automation-conversation.js';
import { createScheduleRunner } from '../src/services/schedules/scheduler-fire.js';
import { createSchedule, finishScheduledStep } from '../src/services/schedules/schedules.js';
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
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return id;
}

describe('Own conversation per automation (#7536)', () => {
  test('automation thread IDs are side threads and round-trip schedule IDs', () => {
    const runThreadId = chiefAutomationThreadId('sched-abc');
    expect(isChiefAutomationThreadId(runThreadId)).toBe(true);
    expect(isChiefSideThreadId(runThreadId)).toBe(true);
    expect(scheduleIdFromAutomationThreadId(runThreadId)).toBe('sched-abc');
    expect(scheduleIdFromAutomationThreadId('chief_thread_normal')).toBeNull();
  });

  test('runs execute in the automation own conversation without writing the trigger prompt to the owner picked thread', async () => {
    const s = boot();
    const ownerThread = seedChiefThread(s, 'thread-owner-report');
    const siblingThread = seedChiefThread(s, 'thread-sibling-clean');
    const baseAt = Date.UTC(2026, 6, 1, 9, 0, 0);

    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: ownerThread,
      kind: 'cron',
      cron: '*/15 * * * *',
      tz: 'UTC',
      prompt: 'Check open pull requests',
      createdBy: s.user.id,
    });
    s.db.update(schedule).set({ nextRunAt: baseAt }).where(eq(schedule.id, created.id)).run();

    const runner = createScheduleRunner(s.svc);
    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    await runner.runSchedule(row, baseAt);

    const runThreadId = chiefAutomationThreadId(created.id);
    const runThread = s.db.select().from(chiefThread).where(eq(chiefThread.id, runThreadId)).get();
    expect(runThread).toBeDefined();

    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, runThreadId)).all(),
    ).toHaveLength(1);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, ownerThread)).all(),
    ).toHaveLength(0);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, siblingThread)).all(),
    ).toHaveLength(0);

    const listedIds = listChiefThreads(s.svc, s.team.id).map((t) => t.id);
    expect(listedIds).not.toContain(runThreadId);

    const relayed = relayAutomationResultToTarget(s.svc, {
      runThreadId,
      stepId: 'step-auto-1',
      answerText: '2 pull requests are ready for review.',
      suppressed: false,
      createdAt: baseAt + 1000,
      scopeProjectId: null,
    });
    expect(relayed).toBe(ownerThread);

    const ownerMsgs = s.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, ownerThread))
      .all();
    expect(ownerMsgs).toHaveLength(1);
    expect(ownerMsgs[0]?.role).toBe('assistant');
    expect(JSON.stringify(ownerMsgs[0]?.content)).toContain(
      '2 pull requests are ready for review.',
    );
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, siblingThread)).all(),
    ).toHaveLength(0);

    const silent = relayAutomationResultToTarget(s.svc, {
      runThreadId,
      stepId: 'step-auto-noop',
      answerText: '<noop/>',
      suppressed: true,
      createdAt: baseAt + 2000,
      scopeProjectId: null,
    });
    expect(silent).toBeNull();
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, ownerThread)).all(),
    ).toHaveLength(1);
  });

  test('busy-wait tracks the automation own conversation and settles cleanly on completion', async () => {
    const s = boot();
    const ownerThread = seedChiefThread(s, 'thread-owner-busy-test');
    const baseAt = Date.UTC(2026, 6, 1, 10, 0, 0);

    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: ownerThread,
      kind: 'cron',
      cron: '*/5 * * * *',
      tz: 'UTC',
      prompt: 'Poll build status',
      precheckCommand: 'true',
      createdBy: s.user.id,
    });
    s.db.update(schedule).set({ nextRunAt: baseAt }).where(eq(schedule.id, created.id)).run();

    const runner = createScheduleRunner(s.svc);
    await runner.runSchedule(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!,
      baseAt,
    );
    const runThreadId = chiefAutomationThreadId(created.id);
    const firstRun = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!;
    expect(firstRun.lastRunStepId).toBeTruthy();

    s.db
      .update(chiefThread)
      .set({ activeRun: { phase: 'chief', stepId: firstRun.lastRunStepId!, claimedAt: baseAt } })
      .where(eq(chiefThread.id, runThreadId))
      .run();

    await runner.runSchedule(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!,
      baseAt + 5 * 60_000,
    );
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, runThreadId)).all(),
    ).toHaveLength(1);

    const firstInput = s.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, runThreadId))
      .get()!;
    consumeCoordinatorInput(s.db, inputRequestId(firstInput));
    settleChiefActiveRun(s.db, runThreadId);
    finishScheduledStep(
      { db: s.db, hub: s.svc.hub, user: s.user, vapidKeys: s.svc.vapidKeys },
      { id: firstRun.lastRunStepId!, buildId: runThreadId, kind: 'chief' },
      { status: 'completed' },
      { assistantText: 'All green' },
    );
    await runner.runSchedule(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()!,
      baseAt + 5 * 60_000 + 10_000,
    );
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, runThreadId)).all(),
    ).toHaveLength(2);
    expect(
      s.db.select().from(coordinatorInput).where(eq(coordinatorInput.threadId, ownerThread)).all(),
    ).toHaveLength(0);
  });
});
