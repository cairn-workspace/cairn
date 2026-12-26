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
  type TailscaleAccess,
  tailnetBootstrapRetryBodySchema,
  tailnetBootstrapStartBodySchema,
} from '@cairn/shared';
import { buildRelayPairingLink } from '@cairn/shared/e2ee-relay';
import { Hono } from 'hono';
import { resolveRelayUrl } from '../config.js';
import type { AppContext } from '../context.js';
import { conditionalGet } from '../lib/conditional-get.js';
import { HttpError, parseWith } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import {
  buildRemoteRoutes,
  createCachedTailscaleBinaryProbeReader,
  createCachedTailscaleServeReader,
  probeTailscaleBinary,
  readTailscaleServeStatus,
  resolveTailscaleAccess,
} from '../lib/remote-routes.js';
import { hasProxyForwardingHeaders, requestPeerOf } from '../lib/request-origin.js';
import { pairedDeviceIdOf } from '../lib/token-auth.js';
import { requestIsSecure, setAuthCookie } from '../services/machines/browser-session.js';
import { browseLanHosts, createCachedLanHostsBrowser } from '../services/machines/mdns.js';
import {
  issuePairingGrant,
  listPairedDevices,
  listPairingGrants,
  pairFromGrant,
  revokePairedDevice,
  revokePairingGrant,
} from '../services/machines/paired-devices.js';
import { submitFeedbackReport } from '../services/system/feedback.js';
import { createPasswordAttempts } from '../services/system/owner-password.js';
import { jsonBody, zodJson } from './helpers.js';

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
  const pairAttempts = createPasswordAttempts();
  const tailscaleServeReader = createCachedTailscaleServeReader(
    remote?.tailscaleServeStatus ?? readTailscaleServeStatus,
  );
  const tailscaleBinaryProbeReader = createCachedTailscaleBinaryProbeReader(
    remote?.tailscaleBinaryProbe ?? probeTailscaleBinary,
  );
  const lanHostsBrowser = createCachedLanHostsBrowser(remote?.browseLanHosts ?? browseLanHosts);
  const isRefreshRequest = (query: (name: string) => string | undefined): boolean =>
    query('refresh') === '1' || query('refresh') === 'true';

  const readTailscaleAccess = async (bypassCache: boolean): Promise<TailscaleAccess> => {
    if (remote === undefined) {
      return resolveTailscaleAccess({ listenHost: '127.0.0.1', listenPort: 0, interfaces: {} });
    }
    if (bypassCache) {
      tailscaleServeReader.invalidate();
      tailscaleBinaryProbeReader.invalidate();
    }
    const tailscaleServeJson = await tailscaleServeReader();
    const routeInputs = {
      listenHost: remote.listenHost,
      listenPort: remote.listenPort,
      interfaces: (remote.networkInterfaces ?? networkInterfaces)(),
      tailscaleServeJson,
    };
    const readyAccess = resolveTailscaleAccess(routeInputs);
    if (readyAccess.state === 'ready') return readyAccess;
    const binaryProbe =
      remote.tailscaleBinaryProbe !== undefined
        ? await tailscaleBinaryProbeReader()
        : remote.tailscaleServeStatus !== undefined
          ? { installed: tailscaleServeJson !== null, connected: tailscaleServeJson !== null }
          : await tailscaleBinaryProbeReader();
    return resolveTailscaleAccess(routeInputs, binaryProbe);
  };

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
      if (isRefreshRequest((name) => c.req.query(name))) {
        tailscaleServeReader.invalidate();
      }
      const tailscaleServeJson = await tailscaleServeReader();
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
      return c.json(await readTailscaleAccess(isRefreshRequest((name) => c.req.query(name))));
    })
    .post('/api/remote/tailscale', async (c) => {
      requireTokenAuthEnabled();
      c.header('cache-control', 'no-store');
      return c.json(await readTailscaleAccess(true));
    })
    .get('/api/remote/lan/hosts', async (c) => {
      const r = reqRemote();
      c.header('cache-control', 'no-store');
      if (isRefreshRequest((name) => c.req.query(name))) {
        lanHostsBrowser.invalidate();
      }
      const hosts = await lanHostsBrowser({ selfInstanceId: r.environmentId });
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
      const relayUrl = resolveRelayUrl(process.env.CAIRN_RELAY_URL);
      const bridge = ctx.relayBridge;
      const relayMeta =
        relayUrl !== undefined && bridge !== undefined
          ? {
              relayUrl,
              roomId: bridge.roomId,
              responderPublicKey: bridge.responderPublicKey,
              pairingLink: buildRelayPairingLink({
                relayUrl,
                roomId: bridge.roomId,
                responderPublicKey: bridge.responderPublicKey,
                environmentId: r.environmentId,
                code: issued.code,
              }),
            }
          : relayUrl !== undefined
            ? { relayUrl }
            : { relayDisabled: true as const };
      return c.json(
        {
          ...issued,
          environmentId: r.environmentId,
          ...relayMeta,
        },
        201,
      );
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
      c.header('cache-control', 'no-store');
      const r = reqRemote();
      if (
        c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json'
      ) {
        return c.json({ error: 'application/json required' }, 415);
      }
      if (ctx.authToken === null) {
        throw new HttpError(409, 'pairing needs token auth, which is turned off');
      }
      const peer = requestPeerOf(c, ctx.trustedProxies);
      const now = nowMs();
      if (pairAttempts.blocked(peer, now)) {
        ctx.logger?.info({ outcome: 'rate-limited', status: 429 }, 'remote pair');
        return c.json(
          { error: 'too many pairing attempts; wait and retry', code: 'rate-limited' },
          429,
        );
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
        pairAttempts.fail(peer, now);
        ctx.logger?.info({ outcome: 'invalid-code', status: 401 }, 'remote pair');
        throw new HttpError(401, 'pairing code is invalid or expired');
      }
      pairAttempts.clear(peer);
      ctx.logger?.info(
        { outcome: 'paired', deviceId: paired.device.id, status: 201 },
        'remote pair',
      );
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
      ctx.relayBridge?.revokeActiveSessions(`device_revoked:${deviceId}`);
      return c.body(null, 204);
    });

  return remote === undefined ? (new Hono() as typeof routes) : routes;
}
