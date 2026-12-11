import { Hono } from 'hono';
import type { AppContext } from './context.js';
import { conditionalGet } from './lib/conditional-get.js';
import { requestOrigin, requireTeam } from './routes-helpers.js';
import { buildBootstrapPayload } from './services/bootstrap.js';

export function createBootstrapRoutes(ctx: AppContext) {
  return new Hono().get('/api/bootstrap', conditionalGet(), async (c) => {
    const teamId = c.req.query('teamId') ?? ctx.team.id;
    requireTeam(ctx, teamId);
    return c.json(
      await buildBootstrapPayload(ctx, {
        teamId,
        origin: requestOrigin(c),
      }),
    );
  });
}
