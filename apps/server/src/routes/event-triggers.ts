import { eventDeliveryStatusSchema, eventTriggerSourceSchema } from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  listEventDeliveryLogs,
  listTeamAutomationActivity,
} from '../state/schedules/event-triggers.js';
import { syncProjectTriggersFromRepo } from '../state/schedules/triggers-as-code.js';
import type { AppContext } from '../system/context.js';
import { integerQuery, optionalNumber, zodQuery } from './helpers.js';

const scheduleLogQuerySchema = z.object({
  projectId: z.string().optional(),
  scheduleId: z.string().optional(),
  status: eventDeliveryStatusSchema.optional(),
  source: eventTriggerSourceSchema.optional(),
  limit: integerQuery({ min: 1, max: 200 }),
});

export function createEventTriggerRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/schedules/deliveries', zodQuery(scheduleLogQuerySchema), (c) => {
      const q = c.req.valid('query');
      return c.json(
        listEventDeliveryLogs(ctx.db, {
          teamId: ctx.team.id,
          projectId: q.projectId,
          scheduleId: q.scheduleId,
          status: q.status,
          source: q.source,
          limit: optionalNumber(q.limit) ?? 50,
        }),
      );
    })
    .get('/api/schedules/activity', zodQuery(scheduleLogQuerySchema), (c) => {
      const q = c.req.valid('query');
      return c.json(
        listTeamAutomationActivity(ctx.db, {
          teamId: ctx.team.id,
          projectId: q.projectId,
          scheduleId: q.scheduleId,
          status: q.status,
          source: q.source,
          limit: optionalNumber(q.limit) ?? 50,
        }),
      );
    })
    .post('/api/projects/:id/triggers/sync', (c) => {
      const result = syncProjectTriggersFromRepo(
        {
          db: ctx.db,
          hub: ctx.hub,
          reposDir: ctx.reposDir,
          workspacesDir: ctx.workspacesDir,
        },
        {
          teamId: ctx.team.id,
          projectId: c.req.param('id'),
          createdBy: ctx.user.id,
        },
      );
      return c.json(result);
    });
}
