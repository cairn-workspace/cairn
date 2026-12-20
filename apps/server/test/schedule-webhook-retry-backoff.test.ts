import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { dueEvent, schedule as scheduleTable } from '../src/db/schema.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { fireScheduleWebhook } from '../src/services/schedules/schedule-webhook.js';
import {
  createSchedule,
  dueSchedules,
  recordScheduleFailure,
} from '../src/services/schedules/schedules.js';
import { bootServer, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

describe('fireScheduleWebhook clears stale retryNotBefore and dueEvent', () => {
  test('newly accepted webhook is immediately due even after prior transient failure backoff', () => {
    const s = bootServer();
    servers.push(s);
    const deps = { db: s.ctx.db, hub: s.ctx.hub, user: s.ctx.user };
    const chiefRow = ensureChief(deps, s.ctx.team.id);
    const thread = coordinatorThreadRow(deps, chiefRow);
    const token = 'wh_test_token_1234567890abcdef';
    const rec = createSchedule(
      deps,
      {
        teamId: s.ctx.team.id,
        createdBy: s.ctx.user.id,
        chiefThreadId: thread.id,
        kind: 'webhook',
        prompt: 'run webhook',
        enabled: true,
      },
      { webhookToken: token },
    );

    const now = Date.now();
    recordScheduleFailure(deps, rec.id, 'Runner is offline', now);
    const afterFail = s.ctx.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, rec.id))
      .get();
    expect(afterFail?.retryNotBefore).not.toBeNull();
    expect(afterFail?.retryNotBefore ?? 0).toBeGreaterThan(now);

    s.ctx.db
      .insert(dueEvent)
      .values({
        id: `schedule:${rec.id}`,
        kind: 'schedule',
        dueAt: now + 60_000,
      })
      .onConflictDoNothing()
      .run();

    const res = fireScheduleWebhook(deps, token, 'delivery-1', { payload: { ok: true } });
    expect(res.result).toBe('fired');

    const afterWebhook = s.ctx.db
      .select()
      .from(scheduleTable)
      .where(eq(scheduleTable.id, rec.id))
      .get();
    expect(afterWebhook?.retryNotBefore).toBeNull();
    expect(
      s.ctx.db
        .select()
        .from(dueEvent)
        .where(eq(dueEvent.id, `schedule:${rec.id}`))
        .get(),
    ).toBeUndefined();
    const due = dueSchedules(deps, Date.now() + 1000);
    expect(due.map((r) => r.id)).toContain(rec.id);
  });
});
