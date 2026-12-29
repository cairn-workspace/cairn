import {
  accountRoutingModeSchema,
  machineAccountLimitResetRequestSchema,
  patchAccountSyncBodySchema,
  retryAccountSyncBodySchema,
  startAccountLoginBodySchema,
  startAccountSyncBodySchema,
  submitAccountLoginCodeBodySchema,
  submitAccountSyncCodeBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import { z } from 'zod';
import { conditionalGet } from '../../lib/conditional-get.js';
import { HttpError, parseWith } from '../../lib/errors.js';
import { redeemMachineVendorAccountLimitReset } from '../../services/machines/machine-account-limit-reset.js';
import {
  cancelMachineAccountLogin,
  getMachineAccountLogin,
  startMachineAccountLogin,
  submitMachineAccountLoginCode,
} from '../../services/machines/machine-account-login.js';
import { ensureFreshAntigravityQuota } from '../../services/machines/machine-account-quota-ensure-fresh.js';
import { refreshMachineVendorAccountQuota } from '../../services/machines/machine-account-quota-refresh.js';
import {
  deleteMachineVendorAccount,
  getMachineAccountsSnapshot,
  parseAccountVendor,
  patchMachineVendorAccount,
  refreshRunnerLogins,
  reorderMachineVendorAccounts,
  setMachineVendorActiveAccount,
  setMachineVendorRoutingMode,
} from '../../services/machines/machine-accounts.js';
import {
  cancelAccountSyncAuthorization,
  listAccountSyncs,
  patchAccountSync,
  retryAccountSync,
  startAccountSync,
  submitAccountSyncCode,
} from '../../services/providers/account-sync.js';
import { getSubscriptionQuota } from '../../services/providers/subscription-quota.js';
import type { AppContext } from '../../system/context.js';
import { jsonBody, requireTeam } from '../helpers.js';

const ensureFreshQuotaBodySchema = z.object({
  machineIds: z.array(z.string().trim().min(1)).max(32).optional(),
  accountIds: z.array(z.string().trim().min(1)).max(64).optional(),
  vendor: z.enum(['antigravity', 'doubao']).optional(),
  trigger: z.enum(['panel_open', 'workbench_visible', 'tray_open', 'manual_refresh']).optional(),
});

export function createAccountResourceRoutes(ctx: AppContext) {
  const keysvc = { db: ctx.db, box: ctx.secretBox };

  return new Hono()
    .get('/api/teams/:id/machines/:mid/accounts', conditionalGet(), async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({
        accounts: await getMachineAccountsSnapshot(ctx, teamId, c.req.param('mid')),
      });
    })

    .post('/api/teams/:id/account-logins/refresh', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(refreshRunnerLogins(ctx, teamId), 202);
    })

    .post('/api/teams/:id/accounts/quota/ensure-fresh', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(ensureFreshQuotaBodySchema, (await jsonBody(c)) ?? {}, 'body');
      return c.json(
        ensureFreshAntigravityQuota(ctx, {
          teamId,
          ...(body.machineIds !== undefined ? { machineIds: body.machineIds } : {}),
          ...(body.accountIds !== undefined ? { accountIds: body.accountIds } : {}),
          ...(body.vendor !== undefined ? { vendor: body.vendor } : {}),
          ...(body.trigger !== undefined ? { trigger: body.trigger } : {}),
        }),
        202,
      );
    })

    .get('/api/teams/:id/account-syncs', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json({ syncs: listAccountSyncs(ctx, teamId) });
    })

    .post('/api/teams/:id/account-syncs', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(startAccountSyncBodySchema, await jsonBody(c), 'body');
      return c.json(startAccountSync(ctx, teamId, body), 202);
    })

    .patch('/api/teams/:id/account-syncs/:syncId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(patchAccountSyncBodySchema, await jsonBody(c), 'body');
      return c.json(patchAccountSync(ctx, teamId, c.req.param('syncId'), body));
    })

    .post('/api/teams/:id/account-syncs/:syncId/retry', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(retryAccountSyncBodySchema, await jsonBody(c), 'body');
      return c.json(retryAccountSync(ctx, teamId, c.req.param('syncId'), body.machineIds), 202);
    })

    .post('/api/teams/:id/account-syncs/:syncId/code', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(submitAccountSyncCodeBodySchema, await jsonBody(c), 'body');
      return c.json(submitAccountSyncCode(ctx, teamId, c.req.param('syncId'), body.code));
    })

    .post('/api/teams/:id/account-syncs/:syncId/cancel', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(cancelAccountSyncAuthorization(ctx, teamId, c.req.param('syncId')));
    })

    .post('/api/teams/:id/machines/:mid/accounts/:vendor/login', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const raw = await jsonBody(c);
      const body = parseWith(startAccountLoginBodySchema, raw ?? {}, 'body');
      const result = startMachineAccountLogin(
        {
          db: ctx.db,
          machineHub: ctx.machineHub,
          hub: ctx.hub,
          ...(ctx.serverAccounts !== undefined ? { serverAccounts: ctx.serverAccounts } : {}),
        },
        {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          ...(body.label !== undefined ? { label: body.label } : {}),
          ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
          ...(body.mode !== undefined ? { mode: body.mode } : {}),
        },
      );
      return c.json(result, 202);
    })

    .get('/api/teams/:id/machines/:mid/accounts/logins/:loginId', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        getMachineAccountLogin(
          {
            db: ctx.db,
            machineHub: ctx.machineHub,
            ...(ctx.serverAccounts !== undefined ? { serverAccounts: ctx.serverAccounts } : {}),
          },
          {
            teamId,
            machineId: c.req.param('mid'),
            loginId: c.req.param('loginId'),
          },
        ),
      );
    })

    .post('/api/teams/:id/machines/:mid/accounts/logins/:loginId/code', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const body = parseWith(submitAccountLoginCodeBodySchema, await jsonBody(c), 'body');
      return c.json(
        submitMachineAccountLoginCode(
          {
            db: ctx.db,
            machineHub: ctx.machineHub,
            ...(ctx.serverAccounts !== undefined ? { serverAccounts: ctx.serverAccounts } : {}),
          },
          {
            teamId,
            machineId: c.req.param('mid'),
            loginId: c.req.param('loginId'),
            code: body.code,
          },
        ),
      );
    })

    .post('/api/teams/:id/machines/:mid/accounts/logins/:loginId/cancel', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return c.json(
        cancelMachineAccountLogin(
          {
            db: ctx.db,
            machineHub: ctx.machineHub,
            hub: ctx.hub,
            ...(ctx.serverAccounts !== undefined ? { serverAccounts: ctx.serverAccounts } : {}),
          },
          {
            teamId,
            machineId: c.req.param('mid'),
            loginId: c.req.param('loginId'),
          },
        ),
      );
    })

    .put('/api/teams/:id/machines/:mid/accounts/:vendor/active', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const body = (await jsonBody(c)) as { accountId?: unknown } | undefined;
      if (typeof body?.accountId !== 'string' || body.accountId.trim() === '') {
        throw new HttpError(400, 'accountId is required');
      }
      return c.json(
        await setMachineVendorActiveAccount(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: body.accountId.trim(),
        }),
      );
    })

    .put('/api/teams/:id/machines/:mid/accounts/:vendor/routing-mode', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const body = (await jsonBody(c)) as { routingMode?: unknown } | undefined;
      const parsed = accountRoutingModeSchema.safeParse(body?.routingMode);
      if (!parsed.success) {
        throw new HttpError(400, 'routingMode must be balanced, order, or manual');
      }
      return c.json(
        await setMachineVendorRoutingMode(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          routingMode: parsed.data,
        }),
      );
    })

    .put('/api/teams/:id/machines/:mid/accounts/:vendor/order', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const body = (await jsonBody(c)) as { accountIds?: unknown } | undefined;
      if (
        !Array.isArray(body?.accountIds) ||
        !body.accountIds.every((s) => typeof s === 'string')
      ) {
        throw new HttpError(400, 'accountIds must be an array of strings');
      }
      return c.json(
        await reorderMachineVendorAccounts(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountIds: body.accountIds,
        }),
      );
    })

    .patch('/api/teams/:id/machines/:mid/accounts/:vendor/:accountId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const body = (await jsonBody(c)) as { label?: unknown; paused?: unknown } | undefined;
      if (body?.label !== undefined && typeof body.label !== 'string') {
        throw new HttpError(400, 'label must be a string');
      }
      if (body?.paused !== undefined && typeof body.paused !== 'boolean') {
        throw new HttpError(400, 'paused must be a boolean');
      }
      return c.json(
        await patchMachineVendorAccount(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: c.req.param('accountId'),
          ...(typeof body?.label === 'string' ? { label: body.label } : {}),
          ...(typeof body?.paused === 'boolean' ? { paused: body.paused } : {}),
        }),
      );
    })

    .post('/api/teams/:id/machines/:mid/accounts/:vendor/:accountId/limit-reset', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      const parsed = machineAccountLimitResetRequestSchema.safeParse(await jsonBody(c));
      if (!parsed.success) {
        throw new HttpError(400, 'idempotencyKey is required');
      }
      return c.json(
        await redeemMachineVendorAccountLimitReset(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: c.req.param('accountId'),
          idempotencyKey: parsed.data.idempotencyKey,
          ...(parsed.data.resetId !== undefined ? { resetId: parsed.data.resetId } : {}),
        }),
      );
    })

    .post('/api/teams/:id/machines/:mid/accounts/:vendor/:accountId/quota/refresh', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      return c.json(
        await refreshMachineVendorAccountQuota(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: c.req.param('accountId'),
        }),
      );
    })

    .delete('/api/teams/:id/machines/:mid/accounts/:vendor/:accountId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const vendor = parseAccountVendor(c.req.param('vendor'));
      return c.json(
        await deleteMachineVendorAccount(ctx, {
          teamId,
          machineId: c.req.param('mid'),
          vendor,
          accountId: c.req.param('accountId'),
          everywhere: c.req.query('everywhere') === '1',
        }),
      );
    })

    .get('/api/teams/:id/subscription-quota/:kind/:accountId', async (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      c.header('Cache-Control', 'no-store');
      return c.json(
        await getSubscriptionQuota(
          { ...keysvc, fetch: ctx.oauthFetch ?? globalThis.fetch },
          teamId,
          c.req.param('kind'),
          c.req.param('accountId'),
          c.req.raw.signal,
        ),
      );
    });
}
