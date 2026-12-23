import {
  webSearchRequestSchema,
  webSearchTestBodySchema,
  webSearchUpdateBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import type { AppContext } from '../../context.js';
import {
  executeWebSearch,
  readWebSearchConfig,
  saveWebSearchConfig,
  testWebSearchConnection,
} from '../../services/integrations/web-search.js';
import { requireTeam, zodJson } from '../helpers.js';

export function createWebSearchResourceRoutes(ctx: AppContext) {
  const deps = () => ({
    db: ctx.db,
    box: ctx.secretBox,
    ...(ctx.webSearchFetch !== undefined ? { fetchImpl: ctx.webSearchFetch } : {}),
  });

  return new Hono()
    .get('/api/teams/:id/web-search', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(readWebSearchConfig(deps(), teamId));
    })
    .put('/api/teams/:id/web-search', zodJson(webSearchUpdateBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      c.header('Cache-Control', 'no-store');
      return c.json(saveWebSearchConfig(deps(), teamId, body));
    })
    .post('/api/teams/:id/web-search/test', zodJson(webSearchTestBodySchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      c.header('Cache-Control', 'no-store');
      const result = await testWebSearchConnection(deps(), teamId, body);
      return c.json(result);
    })
    .post('/api/teams/:id/web-search/query', zodJson(webSearchRequestSchema), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      c.header('Cache-Control', 'no-store');
      const result = await executeWebSearch(deps(), teamId, body, c.req.raw.signal);
      return c.json(result);
    });
}
