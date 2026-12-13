import { type AgentProfileRole, agentProfileRoleSchema, harnessRuntimeSchema } from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { HttpError, notFound } from './lib/errors.js';
import { requireTeam, zodJson } from './routes-helpers.js';
import {
  deleteAgentProfile,
  getAgentProfile,
  listAgentProfiles,
  updateAgentProfileById,
  upsertAgentProfile,
} from './services/hierarchical-workers.js';

const roleSchema = agentProfileRoleSchema;

const createAgentProfileBodySchema = z.object({
  name: z.string().trim().min(1).max(120),
  runtime: harnessRuntimeSchema,
  model: z.string().trim().min(1).max(200).nullable().optional(),
  effort: z.string().trim().min(1).max(64).nullable().optional(),
  accountId: z.string().trim().min(1).max(200).nullable().optional(),
  notes: z.string().max(4000).optional(),
  roles: z.array(roleSchema).min(1),
  meteredApproved: z.boolean().optional(),
});

const updateAgentProfileBodySchema = createAgentProfileBodySchema.partial();

export function createAgentProfileRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/teams/:teamId/agent-profiles', (c) => {
      const teamId = requireTeam(ctx, c.req.param('teamId'));
      const roleParam = c.req.query('role');
      let role: AgentProfileRole | undefined;
      if (roleParam !== undefined && roleParam !== '') {
        const parsed = roleSchema.safeParse(roleParam);
        if (!parsed.success) {
          throw new HttpError(400, 'invalid role filter: expected worker or helper');
        }
        role = parsed.data;
      }
      return c.json({ profiles: listAgentProfiles(ctx.db, teamId, role) });
    })
    .post('/api/teams/:teamId/agent-profiles', zodJson(createAgentProfileBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('teamId'));
      const body = c.req.valid('json');
      const id = upsertAgentProfile(ctx.db, {
        teamId,
        name: body.name,
        runtime: body.runtime,
        model: body.model ?? null,
        effort: body.effort ?? null,
        accountId: body.accountId ?? null,
        notes: body.notes ?? '',
        roles: body.roles,
        meteredApproved: body.meteredApproved ?? false,
      });
      const profile = getAgentProfile(ctx.db, teamId, id);
      if (profile === null) throw new HttpError(500, 'failed to load agent profile');
      return c.json({ profile }, 201);
    })
    .put('/api/teams/:teamId/agent-profiles/:id', zodJson(updateAgentProfileBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('teamId'));
      const id = c.req.param('id');
      const body = c.req.valid('json');
      const profile = updateAgentProfileById(ctx.db, teamId, id, body);
      if (profile === null) throw notFound(`agent profile ${id}`);
      return c.json({ profile });
    })
    .delete('/api/teams/:teamId/agent-profiles/:id', (c) => {
      const teamId = requireTeam(ctx, c.req.param('teamId'));
      const id = c.req.param('id');
      const deleted = deleteAgentProfile(ctx.db, teamId, id);
      if (!deleted) throw notFound(`agent profile ${id}`);
      return c.json({ ok: true, id });
    });
}
