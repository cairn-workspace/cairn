import { CAIRN_HEADERS, eventTriggerSourceSchema } from '@cairn/shared';
import { Hono } from 'hono';
import { ingestExternalEventTrigger } from '../services/schedules/event-triggers.js';
import { fireScheduleWebhook } from '../services/schedules/schedule-webhook.js';
import type { AppContext } from '../system/context.js';

function headerMap(request: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return headers;
}

export function createScheduleWebhookRoutes(ctx: Pick<AppContext, 'db' | 'hub'>) {
  return new Hono()
    .post('/api/webhook/schedule/:token', async (c) => {
      const text = await c.req.text();
      let payload: unknown = null;
      let parseError = false;
      if (text.trim() !== '') {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = text;
          parseError = true;
        }
      }
      const result = fireScheduleWebhook(
        { db: ctx.db, hub: ctx.hub },
        c.req.param('token'),
        c.req.header(CAIRN_HEADERS.delivery) ?? c.req.header('x-github-delivery'),
        { payload, headers: headerMap(c.req.raw), parseError },
      );
      if (result.result === 'unknown') {
        return c.json({ error: 'unknown webhook token' }, 401);
      }
      return c.json(result, 202);
    })
    .post('/api/webhook/events/:source', async (c) => {
      const parsedSource = eventTriggerSourceSchema.safeParse(c.req.param('source'));
      if (!parsedSource.success) {
        return c.json({ error: 'unsupported event trigger source' }, 400);
      }
      const text = await c.req.text();
      let payload: unknown = null;
      let parseError = false;
      if (text.trim() !== '') {
        try {
          payload = JSON.parse(text);
        } catch {
          payload = text;
          parseError = true;
        }
      }
      const result = ingestExternalEventTrigger(
        { db: ctx.db, hub: ctx.hub },
        {
          source: parsedSource.data,
          teamId: c.req.query('teamId') ?? undefined,
          projectId: c.req.query('projectId') ?? undefined,
          payload,
          headers: headerMap(c.req.raw),
          parseError,
        },
      );
      return c.json(result, 202);
    });
}
