import { Hono } from 'hono';
import { z } from 'zod';
import { readDeployLease, updateDeployLease } from '../services/system/deploy-lease.js';
import type { AppContext } from '../system/context.js';
import { zodJson } from './helpers.js';

const ownerSchema = z.object({ owner: z.string().uuid() }).strict();
const acquireSchema = ownerSchema.extend({ ttlMs: z.number().int().min(1).max(3_600_000) });

export function createDeployRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/server/deploy/lease', (c) => c.json(readDeployLease(ctx.db)))
    .put('/api/server/deploy/lease', zodJson(acquireSchema), (c) => {
      const body = c.req.valid('json');
      return c.json(updateDeployLease(ctx.db, body.owner, body.ttlMs));
    })
    .delete('/api/server/deploy/lease', zodJson(ownerSchema), (c) => {
      const body = c.req.valid('json');
      const result = updateDeployLease(ctx.db, body.owner, null);
      ctx.machineHub.wake(ctx.team.id);
      return c.json(result);
    });
}
