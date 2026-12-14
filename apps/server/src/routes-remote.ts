import { createHmac } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import {
  feedbackSubmitBodySchema,
  LOCAL_PROOF_PATH,
  LOCAL_PROOF_PREFIX,
  localProofBodySchema,
  pairBodySchema,
  REMOTE_DESCRIPTOR_VERSION,
  type RemoteDescriptor,
  tailnetBootstrapRetryBodySchema,
  tailnetBootstrapStartBodySchema,
} from '@cairn/shared';
import { Hono } from 'hono';
import type { AppContext } from './context.js';
import { conditionalGet } from './lib/conditional-get.js';
import { HttpError, parseWith } from './lib/errors.js';
import {
  buildRemoteRoutes,
  createCachedTailscaleServeReader,
  probeTailscaleBinary,
  readTailscaleServeStatus,
  resolveTailscaleAccess,
} from './lib/remote-routes.js';
import { hasProxyForwardingHeaders } from './lib/request-origin.js';
import { pairedDeviceIdOf } from './lib/token-auth.js';
import { jsonBody, zodJson } from './routes-helpers.js';
import { requestIsSecure, setAuthCookie } from './services/browser-session.js';
import { submitFeedbackReport } from './services/feedback.js';
import { browseLanHosts } from './services/mdns.js';
import {
  issuePairingGrant,
  listPairedDevices,
  listPairingGrants,
  pairFromGrant,
  revokePairedDevice,
  revokePairingGrant,
} from './services/paired-devices.js';

export function createRemoteRoutes(ctx: AppContext) {
  const remote = ctx.remote;
  const reqRemote = () => {
    if (remote === undefined) throw new HttpError(404, 'Not found');
    return remote;
  };

  const requireTokenAuthEnabled = (): void => {
    if (ctx.authToken === null) {
      throw new HttpError(409, 'pairing needs token auth, which is turned off');
    }
  };

  const FEEDBACK_WINDOW_MS = 60_000;
  const FEEDBACK_MAX_PER_WINDOW = 10;
  const feedbackHits = new Map<string, number[]>();
  const defaultTailscaleServeStatus = createCachedTailscaleServeReader(readTailscaleServeStatus);

  const routes = new Hono()
    .get('/api/remote/descriptor', (c) => {
      const r = reqRemote();
      const descriptor: RemoteDescriptor = {
        environmentId: r.environmentId,
        version: REMOTE_DESCRIPTOR_VERSION,
      };
      c.header('cache-control', 'no-store');
      return c.json(descriptor);
    })
    .post(LOCAL_PROOF_PATH, async (c) => {
      const r = reqRemote();
      if (
        c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
      ) {
        return c.json({ error: 'application/json required' }, 415);
      }
      if (ctx.authToken === null) {
        throw new HttpError(409, 'token auth is turned off');
      }
      if (hasProxyForwardingHeaders(c)) {
        return c.body(null, 403);
      }
      const body = parseWith(localProofBodySchema, await jsonBody(c), 'body');
      const proof = createHmac('sha256', ctx.authToken)
        .update(`${LOCAL_PROOF_PREFIX}${r.environmentId}:${body.nonce}`)
        .digest('hex');
      c.header('cache-control', 'no-store');
      return c.json({ proof });
    })
    .get('/api/remote/routes', async (c) => {
      const r = reqRemote();
      c.header('cache-control', 'no-store');
      let tailscaleServeJson: string | null = null;
      try {
        tailscaleServeJson = await (r.tailscaleServeStatus ?? defaultTailscaleServeStatus)();
      } catch {
        tailscaleServeJson = null;
      }
      const remoteRoutes = buildRemoteRoutes(r.environmentId, {
        listenHost: r.listenHost,
        listenPort: r.listenPort,
        interfaces: (r.networkInterfaces ?? networkInterfaces)(),
        tailscaleServeJson,
      });
      return c.json(remoteRoutes);
    })
    .get('/api/remote/tailscale', async (c) => {
      c.header('cache-control', 'no-store');
      if (remote === undefined) {
        return c.json(
          resolveTailscaleAccess({ listenHost: '127.0.0.1', listenPort: 0, interfaces: {} }),
        );
      }
      let tailscaleServeJson: string | null = null;
      try {
        tailscaleServeJson = await (remote.tailscaleServeStatus ?? defaultTailscaleServeStatus)();
      } catch {
        tailscaleServeJson = null;
      }
      const routeInputs = {
        listenHost: remote.listenHost,
        listenPort: remote.listenPort,
        interfaces: (remote.networkInterfaces ?? networkInterfaces)(),
        tailscaleServeJson,
      };
      const readyAccess = resolveTailscaleAccess(routeInputs);
      if (readyAccess.state === 'ready') return c.json(readyAccess);
      const binaryProbe =
        remote.tailscaleServeStatus !== undefined
          ? { installed: tailscaleServeJson !== null, connected: tailscaleServeJson !== null }
          : await probeTailscaleBinary();
      return c.json(resolveTailscaleAccess(routeInputs, binaryProbe));
    })
    .post('/api/remote/tailscale', async (c) => {
      requireTokenAuthEnabled();
      c.header('cache-control', 'no-store');
      if (remote === undefined) {
        return c.json(
          resolveTailscaleAccess({ listenHost: '127.0.0.1', listenPort: 0, interfaces: {} }),
        );
      }
      let tailscaleServeJson: string | null = null;
      try {
        tailscaleServeJson = await (remote.tailscaleServeStatus ?? defaultTailscaleServeStatus)();
      } catch {
        tailscaleServeJson = null;
      }
      const routeInputs = {
        listenHost: remote.listenHost,
        listenPort: remote.listenPort,
        interfaces: (remote.networkInterfaces ?? networkInterfaces)(),
        tailscaleServeJson,
      };
      const readyAccess = resolveTailscaleAccess(routeInputs);
      if (readyAccess.state === 'ready') return c.json(readyAccess);
      const binaryProbe =
        remote.tailscaleServeStatus !== undefined
          ? { installed: tailscaleServeJson !== null, connected: tailscaleServeJson !== null }
          : await probeTailscaleBinary();
      return c.json(resolveTailscaleAccess(routeInputs, binaryProbe));
    })
    .get('/api/remote/lan/hosts', async (c) => {
      const r = reqRemote();
      c.header('cache-control', 'no-store');
      const browse = r.browseLanHosts ?? browseLanHosts;
      const hosts = await browse({ selfInstanceId: r.environmentId });
      return c.json({ hosts, selfInstanceId: r.environmentId });
    })
    .get('/api/remote/tailnet/peers', async (c) => {
      const r = reqRemote();
      requireTokenAuthEnabled();
      c.header('cache-control', 'no-store');
      if (r.runnerBootstrap === undefined) throw new HttpError(404, 'runner bootstrap unavailable');
      return c.json(await r.runnerBootstrap.discover());
    })
    .post('/api/remote/tailnet/jobs', zodJson(tailnetBootstrapStartBodySchema), async (c) => {
      const r = reqRemote();
      requireTokenAuthEnabled();
      c.header('cache-control', 'no-store');
      if (r.runnerBootstrap === undefined) throw new HttpError(404, 'runner bootstrap unavailable');
      const body = c.req.valid('json');
      return c.json(await r.runnerBootstrap.start(body), 201);
    })
    .post('/api/remote/tailnet/jobs/:id/retry', async (c) => {
      const r = reqRemote();
      requireTokenAuthEnabled();
      c.header('cache-control', 'no-store');
      if (r.runnerBootstrap === undefined) throw new HttpError(404, 'runner bootstrap unavailable');
      const body = parseWith(tailnetBootstrapRetryBodySchema, (await jsonBody(c)) ?? {}, 'body');
      return c.json(await r.runnerBootstrap.retry(c.req.param('id'), body));
    })
    .post('/api/remote/tailnet/jobs/:id/cancel', async (c) => {
      const r = reqRemote();
      requireTokenAuthEnabled();
      c.header('cache-control', 'no-store');
      if (r.runnerBootstrap === undefined) throw new HttpError(404, 'runner bootstrap unavailable');
      return c.json(await r.runnerBootstrap.cancel(c.req.param('id')));
    })
    .get('/api/remote/pairing', (c) => {
      requireTokenAuthEnabled();
      c.header('cache-control', 'no-store');
      return c.json(listPairingGrants(ctx.db));
    })
    .post('/api/remote/pairing', (c) => {
      const r = reqRemote();
      requireTokenAuthEnabled();
      c.header('cache-control', 'no-store');
      const issued = issuePairingGrant(ctx.db);
      return c.json({ ...issued, environmentId: r.environmentId }, 201);
    })
    .delete('/api/remote/pairing/:id', (c) => {
      requireTokenAuthEnabled();
      if (!revokePairingGrant(ctx.db, c.req.param('id'))) {
        throw new HttpError(404, 'pairing code not found');
      }
      return c.body(null, 204);
    })
    .post('/api/feedback', zodJson(feedbackSubmitBodySchema), async (c) => {
      c.header('cache-control', 'no-store');
      const callerKey = pairedDeviceIdOf(c) ?? ctx.user.id;
      const now = Date.now();
      const recent = (feedbackHits.get(callerKey) ?? []).filter(
        (ts) => now - ts < FEEDBACK_WINDOW_MS,
      );
      if (recent.length >= FEEDBACK_MAX_PER_WINDOW) {
        return c.json({ error: 'too many feedback submissions' }, 429);
      }
      const body = c.req.valid('json');
      recent.push(now);
      feedbackHits.set(callerKey, recent);
      const result = await submitFeedbackReport({
        body,
        homeDir: ctx.homeDir,
        dataDir: ctx.dataDir ?? ctx.homeDir,
        extraSecrets: typeof ctx.authToken === 'string' ? [ctx.authToken] : [],
      });
      return c.json(result, 201);
    })
    .post('/api/remote/pair', async (c) => {
      const r = reqRemote();
      if (
        c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
      ) {
        return c.json({ error: 'application/json required' }, 415);
      }
      if (ctx.authToken === null) {
        throw new HttpError(409, 'pairing needs token auth, which is turned off');
      }
      const body = parseWith(pairBodySchema, await jsonBody(c), 'body');
      if (body.environmentId !== undefined && body.environmentId !== r.environmentId) {
        throw new HttpError(409, 'pairing environment mismatch');
      }
      const paired = pairFromGrant(ctx.db, {
        code: body.code,
        teamId: ctx.team.id,
        name: body.name,
      });
      if (paired === null) {
        throw new HttpError(401, 'pairing code is invalid or expired');
      }
      setAuthCookie(
        c,
        paired.sessionToken,
        requestIsSecure(c, ctx.webOrigin, ctx.trustedProxies),
        paired.sessionExpiresAt,
      );
      return c.json(
        { token: paired.token, deviceId: paired.device.id, environmentId: r.environmentId },
        201,
      );
    })
    .get('/api/remote/devices', conditionalGet(), (c) => {
      if (ctx.authToken === null) {
        throw new HttpError(409, 'pairing needs token auth, which is turned off');
      }
      const currentId = pairedDeviceIdOf(c);
      const devices = listPairedDevices(ctx.db, ctx.team.id).map((device) =>
        currentId !== null && device.id === currentId ? { ...device, current: true } : device,
      );
      return c.json(devices);
    })
    .delete('/api/remote/devices/:id', (c) => {
      requireTokenAuthEnabled();
      const deviceId = c.req.param('id');
      if (!revokePairedDevice(ctx.db, ctx.team.id, deviceId)) {
        throw new HttpError(404, 'device not found');
      }
      return c.body(null, 204);
    });

  return remote === undefined ? (new Hono() as typeof routes) : routes;
}
