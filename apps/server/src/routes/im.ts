import { imSlackConnectBodySchema } from '@cairn/shared';
import { Hono } from 'hono';
import type { ImService } from '../integrations/im/core.js';
import { conditionalGet } from '../lib/conditional-get.js';
import { HttpError } from '../lib/errors.js';
import type { AppContext } from '../system/context.js';
import { requireTeam, zodJson } from './helpers.js';

function requireIm(ctx: AppContext): ImService {
  if (ctx.im === undefined) throw new HttpError(503, 'im service is not available');
  return ctx.im;
}

export function createImRoutes(ctx: AppContext) {
  return new Hono()
    .get('/api/teams/:id/im/connections', conditionalGet(), (c) => {
      requireTeam(ctx, c.req.param('id'));
      return c.json({ connections: requireIm(ctx).listConnections(ctx.team.id) });
    })
    .post('/api/teams/:id/im/slack', zodJson(imSlackConnectBodySchema), async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const record = await requireIm(ctx).createConnection(ctx.team.id, 'slack', {
        appToken: body.appToken,
        botToken: body.botToken,
      });
      return c.json({ connection: record });
    })
    .post('/api/teams/:id/im/wechat/login', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      return c.json(await requireIm(ctx).startWechatLogin());
    })
    .get('/api/teams/:id/im/wechat/login/:loginId', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const result = await requireIm(ctx).pollWechatLogin(ctx.team.id, c.req.param('loginId'));
      return c.json(result);
    })
    .delete('/api/teams/:id/im/connections/:connId', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      await requireIm(ctx).deleteConnection(ctx.team.id, c.req.param('connId'));
      return c.json({ ok: true });
    })
    .post('/api/teams/:id/im/connections/:connId/reconnect', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const record = await requireIm(ctx).reconnectConnection(ctx.team.id, c.req.param('connId'));
      return c.json({ connection: record });
    })
    .get('/api/teams/:id/im/pairing-requests', conditionalGet(), (c) => {
      requireTeam(ctx, c.req.param('id'));
      return c.json({ requests: requireIm(ctx).listPairingRequests(ctx.team.id) });
    })
    .post('/api/teams/:id/im/pairing-requests/:requestId/approve', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const record = await requireIm(ctx).decidePairingRequest(
        ctx.team.id,
        c.req.param('requestId'),
        'approved',
      );
      return c.json({ request: record });
    })
    .post('/api/teams/:id/im/pairing-requests/:requestId/reject', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      const record = await requireIm(ctx).decidePairingRequest(
        ctx.team.id,
        c.req.param('requestId'),
        'rejected',
      );
      return c.json({ request: record });
    });
}
