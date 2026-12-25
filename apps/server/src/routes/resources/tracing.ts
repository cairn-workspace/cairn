import { tracingConnectionSchema, tracingUpdateBodySchema } from '@cairn/shared';
import { Hono } from 'hono';
import type { AppContext } from '../../context.js';
import { provideStoredTarget } from '../../runtime-otel-target.js';
import {
  readTracingSettings,
  saveTracingSettings,
  storedTracingTarget,
  testTracingConnection,
} from '../../services/integrations/tracing.js';
import { requireTeam, zodJson } from '../helpers.js';

export function createTracingResourceRoutes(ctx: AppContext) {
  const deps = { db: ctx.db, box: ctx.secretBox };
  provideStoredTarget(() => storedTracingTarget(deps, ctx.team.id));

  return new Hono()
    .get('/api/teams/:id/tracing', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(readTracingSettings(deps, teamId));
    })
    .put('/api/teams/:id/tracing', zodJson(tracingUpdateBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(saveTracingSettings(deps, teamId, c.req.valid('json')));
    })
    .post('/api/teams/:id/tracing/test', zodJson(tracingConnectionSchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(await testTracingConnection(deps, teamId, c.req.valid('json')));
    });
}
