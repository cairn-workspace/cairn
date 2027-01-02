import { eventDeliveryStatusSchema, eventTriggerSourceSchema } from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import {
  listEventDeliveryLogs,
  listTeamAutomationActivity,
} from '../state/schedules/event-triggers.js';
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
    });
}
