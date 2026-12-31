import { chiefAutomationThreadId, scheduleRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread, coordinatorInput, schedule } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { runScheduleNow } from '../src/state/schedules/schedule-run.js';
import { createSchedule, toScheduleRecord } from '../src/state/schedules/schedules.js';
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

function seedChiefThread(s: TestServer, id: string, projectId: string | null = null): string {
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
      projectId,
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

function makeAutoThreadBusy(s: TestServer, scheduleId: string, chiefId: string) {
  const runThreadId = chiefAutomationThreadId(scheduleId);
  const now = nowMs();
  s.db
    .insert(chiefThread)
    .values({
      id: runThreadId,
      chiefId,
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      sessionId: `sess-${runThreadId}`,
      sessionOpenedAt: now,
      title: 'auto',
      activeRun: { phase: 'chief' },
      createdAt: now,
      updatedAt: now,
    })
    .run();
  s.db
    .insert(coordinatorInput)
    .values({
      id: `step-${scheduleId}`,
      threadId: runThreadId,
      stepId: `step-${scheduleId}`,
      kind: 'initial',
      ownerMessageIds: [],
      content: 'running',
      conversationId: null,
      state: 'pending',
      attempt: 1,
      entryId: null,
      successorStepId: null,
      createdAt: now,
    })
    .run();
}

describe('G04 schedule overlap BUFFER_ONE policy and running flag', () => {
  test('skipIfRunning=false buffers at most 1 follow-up run idempotently when already running and reports running=true', () => {
    const s = boot();
    const threadId = seedChiefThread(s, 'thread-g04-buf');
    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'cron',
      cron: '*/10 * * * *',
      tz: 'UTC',
      prompt: 'Check signup',
      skipIfRunning: false,
      createdBy: s.user.id,
    });
    makeAutoThreadBusy(s, created.id, `chief-${threadId}`);

    const beforeRow = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(beforeRow).toBeDefined();
    const beforeRec = scheduleRecordSchema.parse(toScheduleRecord(s.svc, beforeRow!));
    expect(beforeRec.running).toBe(true);

    // First manual trigger while running arms 1 buffered follow-up instead of 409.
    const first = runScheduleNow(s.svc, s.team.id, created.id);
    expect(first.running).toBe(true);
    expect(first.nextRunAt).not.toBeNull();
    const firstKey = first.lastTriggerKey;

    // Second manual trigger while already queued coalesces idempotently (same key, no 409).
    const second = runScheduleNow(s.svc, s.team.id, created.id);
    expect(second.running).toBe(true);
    expect(second.lastTriggerKey).toBe(firstKey);
  });

  test('skipIfRunning=true preserves strict 409 refusal when running or queued', () => {
    const s = boot();
    const threadId = seedChiefThread(s, 'thread-g04-forbid');
    const created = createSchedule(s.svc, {
      teamId: s.team.id,
      chiefThreadId: threadId,
      kind: 'cron',
      cron: '*/10 * * * *',
      tz: 'UTC',
      prompt: 'Strict forbid check',
      skipIfRunning: true,
      createdBy: s.user.id,
    });
    makeAutoThreadBusy(s, created.id, `chief-${threadId}`);

    expect(() => runScheduleNow(s.svc, s.team.id, created.id)).toThrow(/already running/i);
  });
});
