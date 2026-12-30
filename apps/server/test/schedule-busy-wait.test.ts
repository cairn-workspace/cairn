import { chiefAutomationThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  automationRun,
  chief,
  chiefMessage,
  chiefThread,
  coordinatorInput,
  dueEvent,
  schedule,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { consumeCoordinatorInput } from '../src/services/coordinator/coordinator-inputs.js';
import { settleChiefActiveRun } from '../src/services/coordinator/coordinator-turns.js';
import { scheduleChiefThreadTurn } from '../src/services/coordinator/wakes.js';
import { setScheduleClockListener } from '../src/services/schedules/schedule-dispatch.js';
import { createScheduleRunner } from '../src/services/schedules/scheduler-fire.js';
import { createSchedule } from '../src/services/schedules/schedules.js';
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

function makeThreadBusy(s: TestServer, threadId: string, stepId: string, now: number): void {
  s.db
    .insert(coordinatorInput)
    .values({
      id: stepId,
      threadId,
      stepId,
      kind: 'initial',
      state: 'pending',
      ownerMessageIds: [],
      content: 'active turn',
      conversationId: null,
      createdAt: now,
    })
    .run();
  consumeCoordinatorInput(s.db, stepId);
  s.db
    .update(chiefThread)
    .set({ activeRun: { phase: 'chief', stepId, claimedAt: now }, updatedAt: now })
    .where(eq(chiefThread.id, threadId))
    .run();
}

describe('repeating schedule waits while conversation is busy and coalesces missed runs', () => {
  test('waits on busy thread, coalesces missed ticks, and lets sibling free thread fire immediately', async () => {
    const s = boot();
    const busyThread = seedChiefThread(s, 'thread-busy-1');
    const freeThreadId = seedChiefThread(s, 'thread-free-1');
    const baseAt = Date.UTC(2026, 5, 1, 9, 0, 0);
    const fiveMin = 5 * 60 * 1000;

    const busySched = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: busyThread,
      kind: 'cron',
      cron: '*/5 * * * *',
      tz: 'UTC',
      prompt: 'Busy check',
      createdBy: s.user.id,
    });
    const freeSched = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: freeThreadId,
      kind: 'cron',
      cron: '*/5 * * * *',
      tz: 'UTC',
      prompt: 'Free check',
      createdBy: s.user.id,
    });
    s.db.update(schedule).set({ nextRunAt: baseAt }).where(eq(schedule.id, busySched.id)).run();
    s.db.update(schedule).set({ nextRunAt: baseAt }).where(eq(schedule.id, freeSched.id)).run();
    const busyRunThread = seedChiefThread(s, chiefAutomationThreadId(busySched.id));
    const freeRunThread = chiefAutomationThreadId(freeSched.id);
    makeThreadBusy(s, busyRunThread, 'step-busy-initial', baseAt - 10_000);

    const runner = createScheduleRunner(s.svc);
    const getRow = (id: string) => {
      const row = s.db.select().from(schedule).where(eq(schedule.id, id)).get();
      if (!row) throw new Error(`missing schedule ${id}`);
      return row;
    };

    await runner.runSchedule(getRow(busySched.id), baseAt);
    await runner.runSchedule(getRow(freeSched.id), baseAt);

    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, freeRunThread)).all(),
    ).toHaveLength(1);
    expect(getRow(freeSched.id).nextRunAt).toBe(baseAt + fiveMin);

    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, busyRunThread)).all(),
    ).toHaveLength(0);
    expect(getRow(busySched.id).nextRunAt).toBe(baseAt);
    expect(
      s.db.select().from(automationRun).where(eq(automationRun.scheduleId, busySched.id)).all(),
    ).toHaveLength(0);

    await runner.runSchedule(getRow(busySched.id), baseAt + fiveMin);
    await runner.runSchedule(getRow(busySched.id), baseAt + 2 * fiveMin);
    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, busyRunThread)).all(),
    ).toHaveLength(0);
    expect(getRow(busySched.id).nextRunAt).toBe(baseAt + 2 * fiveMin);
    expect(
      s.db.select().from(automationRun).where(eq(automationRun.scheduleId, busySched.id)).all(),
    ).toHaveLength(0);

    settleChiefActiveRun(s.db, busyRunThread);
    await runner.runSchedule(getRow(busySched.id), baseAt + 2 * fiveMin + 30_000);

    expect(
      s.db.select().from(chiefMessage).where(eq(chiefMessage.threadId, busyRunThread)).all(),
    ).toHaveLength(1);
    expect(getRow(busySched.id).nextRunAt).toBe(baseAt + 3 * fiveMin);
    const runs = s.db
      .select()
      .from(automationRun)
      .where(eq(automationRun.scheduleId, busySched.id))
      .all();
    expect(runs).toHaveLength(1);
    expect(runs[0]?.status).toBe('started');
  });

  test('settleChiefActiveRun wakes deferred schedule on freed thread without disturbing sibling busy thread', () => {
    const s = boot();
    const threadA = seedChiefThread(s, 'thread-wake-a');
    const threadB = seedChiefThread(s, 'thread-wake-b');
    const now = nowMs();

    const schedA = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadA,
      kind: 'daily',
      at: now - 60_000,
      tz: 'UTC',
      prompt: 'Wake A',
      createdBy: s.user.id,
    });
    const schedB = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadB,
      kind: 'daily',
      at: now - 60_000,
      tz: 'UTC',
      prompt: 'Wake B',
      createdBy: s.user.id,
    });
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 5_000 })
      .where(eq(schedule.id, schedA.id))
      .run();
    s.db
      .update(schedule)
      .set({ nextRunAt: now - 5_000 })
      .where(eq(schedule.id, schedB.id))
      .run();
    const runThreadA = seedChiefThread(s, chiefAutomationThreadId(schedA.id));
    const runThreadB = seedChiefThread(s, chiefAutomationThreadId(schedB.id));
    makeThreadBusy(s, runThreadA, 'step-a', now - 10_000);
    makeThreadBusy(s, runThreadB, 'step-b', now - 10_000);

    const deferredAt = now + 60_000;
    s.db
      .insert(dueEvent)
      .values([
        {
          id: `schedule:${schedA.id}`,
          kind: 'schedule',
          dueAt: deferredAt,
          intervalMs: null,
          attempts: 0,
        },
        {
          id: `schedule:${schedB.id}`,
          kind: 'schedule',
          dueAt: deferredAt,
          intervalMs: null,
          attempts: 0,
        },
      ])
      .onConflictDoNothing()
      .run();

    let notified = 0;
    setScheduleClockListener(s.db, () => {
      notified += 1;
    });
    try {
      settleChiefActiveRun(s.db, runThreadA);
      expect(notified).toBeGreaterThanOrEqual(1);
      expect(
        s.db
          .select()
          .from(dueEvent)
          .where(eq(dueEvent.id, `schedule:${schedA.id}`))
          .get(),
      ).toBeUndefined();
      expect(
        s.db
          .select()
          .from(dueEvent)
          .where(eq(dueEvent.id, `schedule:${schedB.id}`))
          .get()?.dueAt,
      ).toBe(deferredAt);
    } finally {
      setScheduleClockListener(s.db, null);
    }
  });

  test('explicit skipIfRunning=true still skips and advances nextRunAt when busy', async () => {
    const s = boot();
    const threadId = seedChiefThread(s, 'thread-skip-optin');
    const baseAt = Date.UTC(2026, 5, 1, 10, 0, 0);
    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'cron',
      cron: '*/5 * * * *',
      tz: 'UTC',
      prompt: 'Skip busy',
      skipIfRunning: true,
      createdBy: s.user.id,
    });
    s.db.update(schedule).set({ nextRunAt: baseAt }).where(eq(schedule.id, created.id)).run();
    const skipRunThread = seedChiefThread(s, chiefAutomationThreadId(created.id));
    makeThreadBusy(s, skipRunThread, 'step-skip-1', baseAt - 5_000);

    const runner = createScheduleRunner(s.svc);
    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    if (!row) throw new Error('missing schedule');
    await runner.runSchedule(row, baseAt);

    const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(after?.lastRunStatus).toBe('skipped_running');
    expect(after?.nextRunAt).toBe(baseAt + 5 * 60 * 1000);
  });

  test('seeded randomized busy/free/due interleavings never drop repeating runs and coalesce missed ones to one', () => {
    const s = boot();
    const stepMs = 60_000;
    const baseAt = Date.UTC(2026, 5, 1, 12, 0, 0);

    for (const seed of [17, 42, 99, 2026]) {
      const threadId = seedChiefThread(s, `thread-fuzz-${seed}`);
      const created = createSchedule(s.svc, {
        teamId: s.team.id,
        chiefThreadId: threadId,
        kind: 'cron',
        cron: '*/5 * * * *',
        tz: 'UTC',
        prompt: `Fuzz ${seed}`,
        createdBy: s.user.id,
      });
      s.db.update(schedule).set({ nextRunAt: baseAt }).where(eq(schedule.id, created.id)).run();

      const runThreadId = seedChiefThread(s, chiefAutomationThreadId(created.id));
      let rng = seed;
      const nextRand = () => {
        rng = (rng * 1664525 + 1013904223) >>> 0;
        return rng / 0x100000000;
      };
      let clockNow = baseAt - 10_000;
      let busy = false;
      let pendingDue = false;
      let seq = 0;

      for (let i = 0; i < 40; i += 1) {
        const r = nextRand();
        clockNow += Math.floor(nextRand() * 90_000) + 10_000;
        if (r < 0.3 && !busy) {
          seq += 1;
          makeThreadBusy(s, runThreadId, `fuzz-${seed}-${seq}`, clockNow);
          busy = true;
        } else if (r < 0.6 && busy) {
          settleChiefActiveRun(s.db, runThreadId);
          busy = false;
        }

        const cur = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
        if (!cur || cur.nextRunAt === null) throw new Error('missing fuzz schedule');
        if (cur.nextRunAt <= clockNow) {
          const nextSlot = Math.floor(clockNow / stepMs) * stepMs + stepMs;
          const msgsBefore = s.db
            .select()
            .from(chiefMessage)
            .where(eq(chiefMessage.threadId, runThreadId))
            .all().length;
          const outcome = scheduleChiefThreadTurn(s.svc, {
            scheduleId: created.id,
            teamId: s.team.id,
            threadId,
            prompt: `Fuzz ${seed}`,
            createdBy: s.user.id,
            now: clockNow,
            expectedNextRunAt: cur.nextRunAt,
            nextRunAt: nextSlot,
            recurring: true,
          });
          const after = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
          const msgsAfter = s.db
            .select()
            .from(chiefMessage)
            .where(eq(chiefMessage.threadId, runThreadId))
            .all().length;
          if (busy) {
            expect(outcome).toBe('busy-wait');
            expect(msgsAfter).toBe(msgsBefore);
            expect(after?.nextRunAt).toBe(clockNow);
            pendingDue = true;
          } else {
            expect(outcome).toBe('fired');
            expect(msgsAfter).toBe(msgsBefore + 1);
            expect(after?.nextRunAt).toBe(nextSlot);
            pendingDue = false;
            if (after?.lastRunStepId) {
              consumeCoordinatorInput(s.db, after.lastRunStepId);
              s.db
                .update(chiefThread)
                .set({
                  activeRun: { phase: 'chief', stepId: after.lastRunStepId, claimedAt: clockNow },
                })
                .where(eq(chiefThread.id, runThreadId))
                .run();
              busy = true;
            }
          }
        }
      }
      if (busy) settleChiefActiveRun(s.db, runThreadId);
      if (pendingDue) {
        const cur = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
        if (!cur || cur.nextRunAt === null) throw new Error('missing final fuzz schedule');
        expect(
          scheduleChiefThreadTurn(s.svc, {
            scheduleId: created.id,
            teamId: s.team.id,
            threadId,
            prompt: `Fuzz ${seed}`,
            createdBy: s.user.id,
            now: clockNow,
            expectedNextRunAt: cur.nextRunAt,
            nextRunAt: Math.floor(clockNow / stepMs) * stepMs + stepMs,
            recurring: true,
          }),
        ).toBe('fired');
      }
    }
  });
});
