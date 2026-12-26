import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { schedule } from '../src/db/schema.js';
import { createSchedule } from '../src/services/schedules/schedules.js';
import { H, registerChiefHarness } from './chief-harness.js';
import { req } from './helpers.js';

registerChiefHarness();

test.each([
  { kind: 'cron', cron: '0 9 * * *', tz: 'Asia/Shanghai' },
  { kind: 'once', at: Date.now() + 86_400_000 },
] as const)(
  'a $kind reminder in the conversation stays on when the owner writes again (#7442)',
  async (when) => {
    const reminder = createSchedule(H.s.svc, {
      teamId: H.teamId,
      createdBy: `coordinator:${H.threadId}`,
      chiefThreadId: H.threadId,
      prompt: 'drink water',
      ...when,
    });
    const sent = await req(H.s.app, 'POST', `/api/teams/${H.teamId}/chief/threads`, {
      content: 'thanks',
      clientMessageId: crypto.randomUUID(),
    });
    expect(sent.status).toBe(201);
    const row = H.s.db.select().from(schedule).where(eq(schedule.id, reminder.id)).get();
    expect(row).toMatchObject({ enabled: true, pausedReason: null, nextRunAt: reminder.nextRunAt });
  },
);
