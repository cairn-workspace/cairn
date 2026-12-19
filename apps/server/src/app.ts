import { hasOwnerPassword } from '@cairn/shared/owner-password';
import { Hono } from 'hono';
import { compress } from 'hono/compress';
import { HTTPException } from 'hono/http-exception';
import type { Logger } from 'pino';
import type { AppContext } from './context.js';
import { HttpError } from './lib/errors.js';
import { limitApiRequestBody } from './lib/request-body-limit.js';
import { runWithLocale } from './lib/request-locale.js';
import { registerStaticSpa } from './lib/static-spa.js';
import { registerTokenAuth } from './lib/token-auth.js';
import { createRoutes } from './routes/index.js';
import { createMachineRoutes, registerMachineAuth } from './routes/machine.js';
import { createPreviewRoutes } from './routes/preview.js';
import { createRemoteRoutes } from './routes/remote.js';
import { createRunnerInstallRoutes } from './routes/runner-install.js';
import { resolveBrowserSession } from './services/machines/browser-session.js';
import {
  deviceStreamsOf,
  pairedDeviceExists,
  pairedDeviceIdOfToken,
  touchPairedDevice,
} from './services/machines/paired-devices.js';
import { NotFoundError } from './services/tasks/builds.js';
import { PhaseTransitionError } from './services/tasks/phase.js';

export function createApiRoutes(ctx: AppContext) {
  return new Hono()
    .route('/', createRoutes(ctx))
    .route('/', createMachineRoutes(ctx))
    .route('/', createRemoteRoutes(ctx));
}

export type AppType = ReturnType<typeof createApiRoutes>;

export function createApp(ctx: AppContext, logger?: Logger) {
  const app = new Hono();
  registerTokenAuth(app, ctx.authToken, {
    ownerChannel: ctx.ownerChannel,
    accessExchange: () =>
      ctx.accessVerifier != null || ctx.clerkAuth != null || hasOwnerPassword(ctx.homeDir),
    webOrigin: ctx.webOrigin,
    trustedProxies: ctx.trustedProxies,
    loopbackOwner: ctx.loopbackOwner === true,
    resolveDeviceId: (provided) => pairedDeviceIdOfToken(ctx.db, provided),
    resolveSession: (cookie) => {
      const resolved = resolveBrowserSession(ctx.db, cookie);
      if (resolved?.kind !== 'device') return resolved;
      if (
        resolved.deviceId === null ||
        deviceStreamsOf(ctx.db).isRevoked(resolved.deviceId) ||
        !pairedDeviceExists(ctx.db, resolved.deviceId)
      ) {
        return null;
      }
      touchPairedDevice(ctx.db, resolved.deviceId);
      return resolved;
    },
    redeemTicket: (ticket) => {
      const session = ctx.streamTickets.redeem(ticket);
      if (session?.kind !== 'device') return session;
      if (
        session.deviceId === null ||
        deviceStreamsOf(ctx.db).isRevoked(session.deviceId) ||
        !pairedDeviceExists(ctx.db, session.deviceId)
      ) {
        return null;
      }
      touchPairedDevice(ctx.db, session.deviceId);
      return session;
    },
  });
  const deviceStreams = deviceStreamsOf(ctx.db);
  app.use('/api/*', async (c, next) => {
    c.set('deviceStreams', deviceStreams);
    await runWithLocale(ctx.user.locale ?? 'zh', next);
  });
  app.use('/api/*', compress());
  registerMachineAuth(app, ctx);
  app.use('/api/*', limitApiRequestBody);
  app.route('/', createApiRoutes(ctx));
  app.route('/', createRunnerInstallRoutes(ctx));
  app.route('/', createPreviewRoutes(ctx));
  if (ctx.webDir) registerStaticSpa(app, ctx.webDir);

  app.notFound((c) => c.json({ error: 'Not found' }, 404));
  app.onError((err, c) => {
    if (err instanceof HttpError) {
      return c.json(
        {
          error: err.message,
          ...(err.reason !== undefined ? { reason: err.reason } : {}),
          ...err.fields,
        },
        err.status as 400,
      );
    }
    if (err instanceof HTTPException) {
      return c.json({ error: err.message }, err.status as 400);
    }
    if (err instanceof NotFoundError) {
      return c.json({ error: err.message }, 404);
    }
    if (err instanceof PhaseTransitionError) {
      return c.json({ error: err.message }, 409);
    }
    logger?.error({ err }, 'unhandled error');
    return c.json({ error: 'Internal server error' }, 500);
  });
  return app;
}
