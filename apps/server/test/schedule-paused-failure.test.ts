import { todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { schedule } from '../src/db/schema.js';
import {
  createSchedule,
  pauseSchedule,
  pauseTodoSchedule,
  recordScheduledSessionFailure,
  recordScheduleFailure,
  setScheduleEnabled,
  updateSchedule,
} from '../src/services/schedules/schedules.js';
import { bootServer, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

async function setupSchedule(name: string) {
  const s = bootServer();
  servers.push(s);
  const projectId = await postProject(s.app, name, { localPath: `/tmp/cairn-${name}` });
  const todoDoc = todoRecordSchema.parse(
    await (
      await req(s.app, 'POST', `/api/projects/${projectId}/todos`, { title: name, spec: 'spec' })
    ).json(),
  );
  const created = createSchedule(s.svc, {
    teamId: s.team.id,
    createdBy: 'user',
    todoId: todoDoc.id,
    kind: 'cron',
    cron: '0 9 * * *',
    tz: 'Asia/Shanghai',
    prompt: 'check',
  });
  return { s, todoDoc, created };
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

describe('paused schedule failure settlement (#5803)', () => {
  test('recordScheduledSessionFailure does not write nextRunAt or retryNotBefore on a paused schedule', async () => {
    const { s, created } = await setupSchedule('paused-inflight-fail');
    const now = 1_797_680_000_000;
    s.db
      .update(schedule)
      .set({ lastRunStepId: 's1', lastRunStatus: 'started' })
      .where(eq(schedule.id, created.id))
      .run();
    setScheduleEnabled(s.svc, created.id, { enabled: false }, s.team.id);

    expect(recordScheduledSessionFailure(s.svc, 's1', 'network timeout', now)).toBe(true);
    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
    expect(row?.retryNotBefore).toBeNull();
    expect(row?.pausedReason).toBeNull();
    expect(row?.lastRunStatus).toBe('failed');
    expect(row?.lastRunError).toBe('network timeout');
  });

  test('recordScheduleFailure preserves existing pausedReason when already paused at retry cap', async () => {
    const { s, created } = await setupSchedule('paused-preserve-reason');
    const now = 1_797_680_000_000;
    s.db
      .update(schedule)
      .set({
        consecutiveFailures: 2,
        lastRunStepId: 's2',
        lastRunStatus: 'started',
        retryNotBefore: now + 60_000,
      })
      .where(eq(schedule.id, created.id))
      .run();
    pauseSchedule(s.svc, created.id, 'human_takeover');

    const result = recordScheduleFailure(s.svc, created.id, 'network timeout', now, 's2');
    expect(result.paused).toBe(false);
    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(row?.enabled).toBe(false);
    expect(row?.nextRunAt).toBeNull();
    expect(row?.retryNotBefore).toBeNull();
    expect(row?.pausedReason).toBe('human_takeover');
    expect(row?.lastRunStatus).toBe('failed');
    expect(row?.lastRunError).toBe('network timeout');
  });

  test('disabling or pausing a schedule clears stale retryNotBefore across all pause paths', async () => {
    const { s, todoDoc, created } = await setupSchedule('clear-retry-not-before');
    const backoffAt = 1_797_680_300_000;

    s.db
      .update(schedule)
      .set({ retryNotBefore: backoffAt })
      .where(eq(schedule.id, created.id))
      .run();
    setScheduleEnabled(s.svc, created.id, { enabled: false }, s.team.id);
    expect(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.retryNotBefore,
    ).toBeNull();

    setScheduleEnabled(s.svc, created.id, { enabled: true }, s.team.id);
    s.db
      .update(schedule)
      .set({ retryNotBefore: backoffAt })
      .where(eq(schedule.id, created.id))
      .run();
    pauseTodoSchedule(s.svc, todoDoc.id, 'todo_done');
    expect(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.retryNotBefore,
    ).toBeNull();

    setScheduleEnabled(s.svc, created.id, { enabled: true }, s.team.id);
    s.db
      .update(schedule)
      .set({ retryNotBefore: backoffAt })
      .where(eq(schedule.id, created.id))
      .run();
    updateSchedule(s.svc, created.id, {
      teamId: s.team.id,
      kind: 'cron',
      cron: '0 9 * * *',
      tz: 'Asia/Shanghai',
      prompt: 'check',
      enabled: false,
    });
    expect(
      s.db.select().from(schedule).where(eq(schedule.id, created.id)).get()?.retryNotBefore,
    ).toBeNull();
  });
});
