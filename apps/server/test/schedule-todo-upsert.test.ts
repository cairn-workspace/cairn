import { scheduleRecordSchema, todoRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { automationRun, dueEvent } from '../src/db/schema.js';
import { bootServer, postProject, req } from './helpers.js';

describe('POST /api/schedules todoId upsert', () => {
  test('preserves schedule id, keeps automation_run history, and clears stale due_event on conflict', async () => {
    const s = bootServer();
    try {
      const now = Date.now();
      const projectId = await postProject(s.app, 'Upsert Project', {
        localPath: '/tmp/cairn-schedule-upsert',
      });
      const todoDoc = todoRecordSchema.parse(
        await (
          await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
            title: 'Scheduled Todo',
            spec: 'run checks',
          })
        ).json(),
      );

      const firstRes = await req(s.app, 'POST', '/api/schedules', {
        todoId: todoDoc.id,
        kind: 'cron',
        cron: '0 9 * * *',
        tz: 'Asia/Shanghai',
        prompt: 'first prompt',
      });
      expect(firstRes.status).toBe(201);
      const first = scheduleRecordSchema.parse(await firstRes.json());

      s.db
        .insert(automationRun)
        .values({
          id: 'run-upsert-1',
          scheduleId: first.id,
          teamId: s.team.id,
          triggerKind: 'schedule',
          status: 'completed',
          createdAt: now,
        })
        .run();
      s.db
        .insert(dueEvent)
        .values({
          id: `schedule:${first.id}`,
          kind: 'schedule',
          dueAt: now + 60_000,
        })
        .run();

      const secondRes = await req(s.app, 'POST', '/api/schedules', {
        todoId: todoDoc.id,
        kind: 'cron',
        cron: '0 10 * * *',
        tz: 'Asia/Shanghai',
        prompt: 'second prompt',
      });
      expect(secondRes.status).toBe(201);
      const second = scheduleRecordSchema.parse(await secondRes.json());

      expect(second.id).toBe(first.id);
      expect(second.createdAt).toBe(first.createdAt);
      expect(second.cron).toBe('0 10 * * *');
      expect(second.prompt).toBe('second prompt');

      const runRow = s.db
        .select()
        .from(automationRun)
        .where(eq(automationRun.id, 'run-upsert-1'))
        .get();
      expect(runRow?.scheduleId).toBe(first.id);

      const staleDue = s.db
        .select()
        .from(dueEvent)
        .where(eq(dueEvent.id, `schedule:${first.id}`))
        .get();
      expect(staleDue).toBeUndefined();
    } finally {
      s.dispose();
    }
  });
});
