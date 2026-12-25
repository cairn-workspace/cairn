import {
  pushSubscriptionBodySchemaForHosts,
  pushSubscriptionDeleteBodySchema,
} from '@cairn/shared';
import { and, asc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { chiefThread, pushDelivery, pushSubscription, todo } from '../db/schema.js';
import { notFound, parseWith } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { pairedDeviceIdOf } from '../lib/token-auth.js';
import { flushHeldUpdatesNow } from '../services/coordinator/holding-updates.js';
import { getChiefThread, requireWritableThread } from '../services/coordinator/service.js';
import { assertDeviceActive } from '../services/machines/paired-devices.js';
import { formatApnsEndpoint, loadApnsConfigFromEnv } from '../services/notifications/apns.js';
import { reconcilePendingAwayNotifications } from '../services/notifications/notification-router.js';
import { CAIRN_NATIVE_HOME_LINK } from '../services/notifications/push.js';
import { pushAlertWakeups, sendMustReachAlert } from '../services/notifications/push-alerts.js';
import { clearClientPresence, recordClientPresence } from '../services/tasks/thread-presence.js';
import { jsonBody, requireTeam, svcOf, zodJson } from './helpers.js';

const clientPresenceBodySchema = z
  .object({
    clientId: z.string().min(1).max(128),
    kind: z.enum(['desktop', 'web']),
    focused: z.boolean(),
    activeThreadId: z.string().min(1).max(128).nullable(),
    screenLocked: z.boolean(),
    systemIdleSec: z.number().min(0).max(10_000_000),
    canNotify: z.boolean(),
    seq: z.number().int().min(0),
    automation: z.boolean().optional(),
    lastActivityAt: z.number().int().min(0).optional(),
    userActivity: z.boolean().optional(),
  })
  .strict();

const presencePostBodySchema = clientPresenceBodySchema;

const presenceDeleteBodySchema = z
  .object({
    clientId: z.string().min(1).max(128),
    seq: z.number().int().min(0).optional(),
  })
  .strict();

const requestWindows = new WeakMap<AppContext, Map<string, number[]>>();

function allowRequest(ctx: AppContext, key: string): boolean {
  const now = Date.now();
  const windows = requestWindows.get(ctx) ?? new Map<string, number[]>();
  const recent = (windows.get(key) ?? []).filter((timestamp) => now - timestamp < 60_000);
  if (recent.length >= 30) return false;
  recent.push(now);
  windows.set(key, recent);
  requestWindows.set(ctx, windows);
  return true;
}

const pushReceiptBodySchema = z.object({ id: z.string().min(1).max(128) }).strict();
const pushTestBodySchema = z.object({ userId: z.string() }).strict();
const apnsDeviceBodySchema = z
  .object({
    deviceToken: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{64,256}$/, 'invalid APNs device token'),
    environment: z.enum(['production', 'sandbox']).default('production'),
  })
  .strict();

export function createPushRoutes(ctx: AppContext) {
  return new Hono()
    .post('/api/teams/:id/presence', zodJson(presencePostBodySchema), (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      if (body.activeThreadId !== null) {
        const todoRow = ctx.db
          .select({ id: todo.id })
          .from(todo)
          .where(and(eq(todo.id, body.activeThreadId), eq(todo.teamId, ctx.team.id)))
          .get();
        const chiefRow =
          todoRow !== undefined
            ? undefined
            : ctx.db
                .select({ id: chiefThread.id })
                .from(chiefThread)
                .where(
                  and(eq(chiefThread.id, body.activeThreadId), eq(chiefThread.teamId, ctx.team.id)),
                )
                .get();
        if (todoRow === undefined && chiefRow === undefined) {
          return c.json({ error: 'thread not found' }, 404);
        }
      }
      const { accepted, shouldReconcile } = recordClientPresence(ctx.db, {
        userId: ctx.user.id,
        teamId: ctx.team.id,
        clientId: body.clientId,
        kind: body.kind,
        focused: body.focused,
        activeThreadId: body.activeThreadId,
        screenLocked: body.screenLocked,
        systemIdleSec: body.systemIdleSec,
        canNotify: body.canNotify,
        seq: body.seq,
        automation: body.automation === true,
        ...(body.lastActivityAt !== undefined ? { lastActivityAt: body.lastActivityAt } : {}),
        ...(body.userActivity !== undefined ? { userActivity: body.userActivity } : {}),
      });
      if (accepted && shouldReconcile) {
        reconcilePendingAwayNotifications(
          { db: ctx.db, hub: ctx.hub, user: ctx.user, vapidKeys: ctx.vapidKeys },
          ctx.user.id,
        );
      }
      return c.json({ ok: true, accepted });
    })
    .delete('/api/teams/:id/presence', zodJson(presenceDeleteBodySchema), (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      clearClientPresence(ctx.db, ctx.user.id, body.clientId, body.seq);
      return c.json({ ok: true });
    })
    .post('/api/teams/:id/chief/threads/:threadId/holding-updates/flush', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      const threadId = c.req.param('threadId');
      const svc = svcOf(ctx);
      const thread = getChiefThread(svc, threadId);
      if (!thread || thread.teamId !== teamId) throw notFound(`chief thread ${threadId}`);
      requireWritableThread(ctx.db, thread);
      const flushed = flushHeldUpdatesNow(svc, threadId, 'manual');
      return c.json({ ok: true, flushed });
    })
    .post('/api/teams/:id/push/receipts', zodJson(pushReceiptBodySchema), (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      const row = ctx.db
        .select()
        .from(pushDelivery)
        .where(
          and(
            eq(pushDelivery.id, body.id),
            eq(pushDelivery.userId, ctx.user.id),
            eq(pushDelivery.teamId, ctx.team.id),
          ),
        )
        .get();
      if (row === undefined) return c.json({ error: 'push delivery not found' }, 404);
      if (row.receivedAt === null)
        ctx.db
          .update(pushDelivery)
          .set({ receivedAt: nowMs() })
          .where(eq(pushDelivery.id, row.id))
          .run();
      pushAlertWakeups.notify(row.id);
      return c.json({ ok: true });
    })
    .post('/api/teams/:id/push/test', zodJson(pushTestBodySchema), (c) => {
      requireTeam(ctx, c.req.param('id'));
      const body = c.req.valid('json');
      if (body.userId !== ctx.user.id) return c.json({ error: 'push user not found' }, 404);
      if (!allowRequest(ctx, `${ctx.user.id}:test`))
        return c.json({ error: 'too many push test requests' }, 429);
      const id = newRecordId();
      void sendMustReachAlert(
        ctx.db,
        ctx.vapidKeys ?? null,
        ctx.user.id,
        ctx.team.id,
        {
          title: 'test: batch paused',
          body: 'Push delivery test',
          href: CAIRN_NATIVE_HOME_LINK,
          tag: 'push-test',
        },
        undefined,
        id,
      ).catch(() => {
        process.stderr.write(`ALERT DISPATCH FAILED ${id}\n`);
      });
      return c.json({ id }, 202);
    })
    .get('/api/teams/:id/push/test/:deliveryId', (c) => {
      requireTeam(ctx, c.req.param('id'));
      const row = ctx.db
        .select()
        .from(pushDelivery)
        .where(
          and(
            eq(pushDelivery.id, c.req.param('deliveryId')),
            eq(pushDelivery.userId, ctx.user.id),
            eq(pushDelivery.teamId, ctx.team.id),
          ),
        )
        .get();
      if (!row) return c.json({ error: 'push delivery not found' }, 404);
      return c.json({
        id: row.id,
        push: { status: row.pushStatus },
        alertStatus: row.alertStatus,
        receivedAt: row.receivedAt,
      });
    })
    .get('/api/teams/:id/push/key', (c) => {
      requireTeam(ctx, c.req.param('id'));
      if (ctx.vapidKeys == null) {
        return c.json({ error: 'web push not configured' }, 404);
      }
      return c.json({ publicKey: ctx.vapidKeys.publicKey });
    })
    .post('/api/teams/:id/push/subscriptions', async (c) => {
      requireTeam(ctx, c.req.param('id'));
      if (!allowRequest(ctx, `${ctx.user.id}:subscribe`)) {
        return c.json({ error: 'too many push subscription requests' }, 429);
      }
      const body = parseWith(
        pushSubscriptionBodySchemaForHosts(ctx.pushEndpointHosts),
        await jsonBody(c),
        'body',
      );
      const existing = ctx.db
        .select({ userId: pushSubscription.userId, teamId: pushSubscription.teamId })
        .from(pushSubscription)
        .where(eq(pushSubscription.endpoint, body.endpoint))
        .get();
      if (
        existing !== undefined &&
        (existing.userId !== ctx.user.id || existing.teamId !== ctx.team.id)
      ) {
        return c.json({ error: 'push endpoint already belongs to another account' }, 409);
      }
      assertDeviceActive(c);
      const createdAt = nowMs();
      ctx.db
        .insert(pushSubscription)
        .values({
          id: newRecordId(),
          userId: ctx.user.id,
          teamId: ctx.team.id,
          endpoint: body.endpoint,
          p256dh: body.keys.p256dh,
          auth: body.keys.auth,
          pairedDeviceId: pairedDeviceIdOf(c),
          createdAt,
        })
        .onConflictDoUpdate({
          target: pushSubscription.endpoint,
          set: {
            userId: ctx.user.id,
            teamId: ctx.team.id,
            p256dh: body.keys.p256dh,
            auth: body.keys.auth,
            pairedDeviceId: pairedDeviceIdOf(c),
            createdAt,
          },
        })
        .run();
      const oldest = ctx.db
        .select({ id: pushSubscription.id })
        .from(pushSubscription)
        .where(
          and(eq(pushSubscription.userId, ctx.user.id), eq(pushSubscription.teamId, ctx.team.id)),
        )
        .orderBy(asc(pushSubscription.createdAt), sql`rowid ASC`)
        .all()
        .slice(0, -20);
      for (const row of oldest) {
        ctx.db.delete(pushSubscription).where(eq(pushSubscription.id, row.id)).run();
      }
      return c.json({ ok: true }, 201);
    })
    .delete('/api/teams/:id/push/subscriptions', zodJson(pushSubscriptionDeleteBodySchema), (c) => {
      requireTeam(ctx, c.req.param('id'));
      if (!allowRequest(ctx, `${ctx.user.id}:unsubscribe`)) {
        return c.json({ error: 'too many push subscription requests' }, 429);
      }
      const body = c.req.valid('json');
      ctx.db
        .delete(pushSubscription)
        .where(
          and(
            eq(pushSubscription.endpoint, body.endpoint),
            eq(pushSubscription.userId, ctx.user.id),
            eq(pushSubscription.teamId, ctx.team.id),
          ),
        )
        .run();
      return c.body(null, 204);
    })
    .post('/api/teams/:id/push/apns/devices', zodJson(apnsDeviceBodySchema), (c) => {
      requireTeam(ctx, c.req.param('id'));
      if (!allowRequest(ctx, `${ctx.user.id}:subscribe`)) {
        return c.json({ error: 'too many push subscription requests' }, 429);
      }
      const body = c.req.valid('json');
      const endpoint = formatApnsEndpoint(body.deviceToken, body.environment);
      const existing = ctx.db
        .select({ userId: pushSubscription.userId, teamId: pushSubscription.teamId })
        .from(pushSubscription)
        .where(eq(pushSubscription.endpoint, endpoint))
        .get();
      if (
        existing !== undefined &&
        (existing.userId !== ctx.user.id || existing.teamId !== ctx.team.id)
      ) {
        return c.json({ error: 'push endpoint already belongs to another account' }, 409);
      }
      assertDeviceActive(c);
      const createdAt = nowMs();
      ctx.db
        .insert(pushSubscription)
        .values({
          id: newRecordId(),
          userId: ctx.user.id,
          teamId: ctx.team.id,
          endpoint,
          p256dh: 'apns',
          auth: body.environment,
          pairedDeviceId: pairedDeviceIdOf(c),
          createdAt,
        })
        .onConflictDoUpdate({
          target: pushSubscription.endpoint,
          set: {
            userId: ctx.user.id,
            teamId: ctx.team.id,
            p256dh: 'apns',
            auth: body.environment,
            pairedDeviceId: pairedDeviceIdOf(c),
            createdAt,
          },
        })
        .run();
      const oldest = ctx.db
        .select({ id: pushSubscription.id })
        .from(pushSubscription)
        .where(
          and(eq(pushSubscription.userId, ctx.user.id), eq(pushSubscription.teamId, ctx.team.id)),
        )
        .orderBy(asc(pushSubscription.createdAt), sql`rowid ASC`)
        .all()
        .slice(0, -20);
      for (const row of oldest) {
        ctx.db.delete(pushSubscription).where(eq(pushSubscription.id, row.id)).run();
      }
      return c.json({ ok: true, endpoint, configured: loadApnsConfigFromEnv() !== null }, 201);
    })
    .delete('/api/teams/:id/push/apns/devices', zodJson(apnsDeviceBodySchema), (c) => {
      requireTeam(ctx, c.req.param('id'));
      if (!allowRequest(ctx, `${ctx.user.id}:unsubscribe`)) {
        return c.json({ error: 'too many push subscription requests' }, 429);
      }
      const body = c.req.valid('json');
      const endpoint = formatApnsEndpoint(body.deviceToken, body.environment);
      ctx.db
        .delete(pushSubscription)
        .where(
          and(
            eq(pushSubscription.endpoint, endpoint),
            eq(pushSubscription.userId, ctx.user.id),
            eq(pushSubscription.teamId, ctx.team.id),
          ),
        )
        .run();
      return c.body(null, 204);
    });
}
