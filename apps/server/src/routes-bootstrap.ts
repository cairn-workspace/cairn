import { Hono } from 'hono';
import type { AppContext } from './context.js';
import { conditionalGet } from './lib/conditional-get.js';
import { requestOrigin, requireTeam } from './routes-helpers.js';
import { buildBootstrapPayload } from './services/bootstrap.js';

export function createBootstrapRoutes(ctx: AppContext) {
  return new Hono().get(
    '/api/bootstrap',
    conditionalGet({ countdownJsonKeys: ['resumeExpiresInMs'] }),
    async (c) => {
      const teamId = requireTeam(ctx, c.req.query('teamId') ?? ctx.team.id);
      return c.json(
        await buildBootstrapPayload(ctx, {
          teamId,
          origin: requestOrigin(c),
        }),
      );
    },
  );
}
