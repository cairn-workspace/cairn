import { Hono } from 'hono';
import { z } from 'zod';
import { conditionalGet } from '../lib/conditional-get.js';
import { buildBootstrapPayload } from '../services/system/bootstrap.js';
import type { AppContext } from '../system/context.js';
import { requestOrigin, requireTeam, zodQuery } from './helpers.js';

const bootstrapQuerySchema = z.object({
  teamId: z.string().optional(),
  mode: z.enum(['full', 'skeleton']).optional(),
});

const bootstrapModeSchema = z.enum(['full', 'skeleton']);

export function createBootstrapRoutes(ctx: AppContext) {
  return new Hono().get(
    '/api/bootstrap',
    conditionalGet({ countdownJsonKeys: ['resumeExpiresInMs'] }),
    zodQuery(bootstrapQuerySchema),
    async (c) => {
      const q = c.req.valid('query');
      const teamId = requireTeam(ctx, q.teamId ?? ctx.team.id);
      const headerMode = bootstrapModeSchema.safeParse(c.req.header('x-cairn-bootstrap-mode'));
      const res = c.json(
        await buildBootstrapPayload(ctx, {
          teamId,
          origin: requestOrigin(c),
          mode: q.mode ?? (headerMode.success ? headerMode.data : 'full'),
        }),
      );
      res.headers.append('vary', 'X-Cairn-Bootstrap-Mode');
      return res;
    },
  );
}
