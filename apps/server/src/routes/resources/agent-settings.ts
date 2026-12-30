import { Hono } from 'hono';
import {
  buildDesensitizedAgentSnapshot,
  patchAgentToolGroupsBodySchema,
  readAgentToolSettings,
  updateAgentToolGroups,
} from '../../services/coordinator/agent-settings-control-plane.js';
import type { AppContext } from '../../system/context.js';
import { requireTeam, zodJson } from '../helpers.js';

export function createAgentSettingsResourceRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/teams/:id/settings/agent-tools', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(readAgentToolSettings(ctx.db, teamId));
    })
    .patch('/api/teams/:id/settings/agent-tools', zodJson(patchAgentToolGroupsBodySchema), (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(updateAgentToolGroups(ctx.db, teamId, c.req.valid('json').groups));
    })
    .get('/api/teams/:id/settings/agent-snapshot', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(buildDesensitizedAgentSnapshot(ctx.db, teamId));
    });
}
