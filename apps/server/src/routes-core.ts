import { readFileSync } from 'node:fs';
import {
  BROWSER_AUTH_HEADER,
  type ClerkAuthConfigResponse,
  DEVICE_TOKEN_PATH,
  DEVICE_TOKEN_PREFIX,
  dailyUsageQuerySchema,
  hostMigrationDeleteBodySchema,
  hostMigrationMoveBodySchema,
  isBrowserAuthExempt,
  mintDeviceTokenBodySchema,
  OWNER_PASSWORD_PATH,
  OWNER_PASSWORD_SETTING_PATH,
  type OwnerPasswordState,
  ownerPasswordSetBodySchema,
  ownerPasswordSignInBodySchema,
  patchRoutingRuleBodySchema,
  patchUserBodySchema,
  patchWorkPolicyBodySchema,
  policyUseSchema,
  putLocalApiBodySchema,
  putTopModelsBodySchema,
  routeUseSchema,
  serverUpdateRequestBodySchema,
  streamConversationsBodySchema,
  type TeamMember,
} from '@cairn/shared';
import {
  hasOwnerPassword,
  verifyOwnerPassword,
  writeOwnerPassword,
} from '@cairn/shared/owner-password';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { z } from 'zod';
import type { AppContext } from './context.js';
import { team, user } from './db/schema.js';
import { toTeamRecord } from './db/seed.js';
import { conditionalGet } from './lib/conditional-get.js';
import { HttpError, parseWith } from './lib/errors.js';
import { nowMs } from './lib/ids.js';
import { requestOrigin, requestPeerOf } from './lib/request-origin.js';
import { openSseStream } from './lib/sse-headers.js';
import {
  isOpenRemotePath,
  matchesAuthToken,
  pairedDeviceIdOf,
  sameOriginPageWrite,
} from './lib/token-auth.js';
import { t } from './lib/ui.js';
import { jsonBody, requireTeam, SESSION_COOKIE, zodJson, zodQuery } from './routes-helpers.js';
import { noteAutomaticAccountSwitchingChanged } from './services/automatic-account-switch.js';
import { readTeamRoutingSettings } from './services/bootstrap.js';
import {
  AUTH_COOKIE,
  clearAuthCookie,
  issueBrowserSession,
  requestIsSecure,
  resolveBrowserSession,
  revokeAllExternalBrowserSessions,
  revokeBrowserSession,
  setAuthCookie,
} from './services/browser-session.js';
import { releaseParkedCoordinatorSteps } from './services/chief.js';
import { conversationUsage } from './services/conversation-usage.js';
import { readDeployStatus } from './services/deploy-status.js';
import { createSerialConnection } from './services/events.js';
import {
  deleteLocalHostMigrationData,
  exportHostMigrationBundle,
  importHostMigrationBundle,
  moveHostMigration,
  hostMigrationStatus as readHostMigrationStatus,
} from './services/host-migration.js';
import { getModelRouting } from './services/model-routing.js';
import { handleDeliveryFailed, setNotificationVapidKeys } from './services/notification-router.js';
import {
  listUnreadEntityIds,
  markNotificationRead,
  markNotificationUnread,
} from './services/notifications.js';
import { createPasswordAttempts } from './services/owner-password.js';
import {
  createPairedDevice,
  deviceStreamsOf,
  hasRoomForDevice,
  pairedDeviceExists,
  pairedDeviceIdOfToken,
} from './services/paired-devices.js';
import {
  coordinatorProfile,
  upsertRoutingRule,
  upsertWorkPolicy,
} from './services/routing-rules.js';
import { buildServerVersionResponse, requestHostUpdate } from './services/server-version.js';
import { filterKnownSkillIds } from './services/skills.js';
import { startTeamStreamSession, streamSessionsOf } from './services/team-stream-session.js';
import { conversationTeamId } from './services/tool-guards.js';
import { readTopModels, writeTopModels } from './services/top-models.js';
import { dailyUsage } from './services/usage-daily.js';

const deliveryFailedBodySchema = z.object({ deliveryId: z.string().min(1).max(128) }).strict();

const ACCESS_REFUSALS = {
  invalid: { status: 401, error: 'Unauthorized' },
  'not-allowed': { status: 403, error: 'this account is not allowed' },
  unavailable: { status: 503, error: 'Cloudflare Access keys are unavailable' },
} as const;

const CLERK_REFUSALS = {
  invalid: { status: 401, error: 'Unauthorized' },
  'not-allowed': { status: 403, error: 'this account is not allowed' },
  unavailable: { status: 503, error: 'Clerk keys are unavailable' },
} as const;

export function createCoreRoutes(ctx: AppContext) {
  const streamSessions = streamSessionsOf(ctx);
  const passwordAttempts = createPasswordAttempts();

  const authRoutes = new Hono()
    .get('/api/auth/session', (c) => c.body(null, 204))
    .use('/api/*', async (c, next) => {
      if (
        !getCookie(c, SESSION_COOKIE) &&
        !isOpenRemotePath(c.req.path) &&
        !isBrowserAuthExempt(c.req.path)
      ) {
        setCookie(c, SESSION_COOKIE, ctx.user.id, { httpOnly: true, path: '/' });
      }
      await next();
    })
    .post('/api/auth/access', async (c) => {
      const site = c.req.header('sec-fetch-site');
      if (site !== undefined && site !== 'same-origin' && site !== 'none') {
        return c.json({ error: 'same-origin proof required' }, 403);
      }
      const bearerMatch = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '');
      const bearerToken = bearerMatch?.[1]?.trim() ?? null;
      if (bearerToken?.startsWith(DEVICE_TOKEN_PREFIX)) {
        if (ctx.authToken === null) {
          return c.json({ error: 'pairing needs token auth, which is turned off' }, 409);
        }
        const deviceId = pairedDeviceIdOfToken(ctx.db, bearerToken);
        if (
          deviceId === null ||
          deviceStreamsOf(ctx.db).isRevoked(deviceId) ||
          !pairedDeviceExists(ctx.db, deviceId)
        ) {
          ctx.logger?.info({ outcome: 'invalid-device', status: 401 }, 'device access exchange');
          return c.json({ error: 'Unauthorized' }, 401);
        }
        ctx.logger?.info({ outcome: 'device', deviceId, status: 200 }, 'device access exchange');
        const session = issueBrowserSession(ctx.db, 'device', deviceId);
        setAuthCookie(
          c,
          session.token,
          requestIsSecure(c, ctx.webOrigin, ctx.trustedProxies),
          session.expiresAt,
        );
        return c.json({ ok: true });
      }
      if (ctx.accessVerifier == null) return c.json({ error: 'Not found' }, 404);
      const verdict = await ctx.accessVerifier(c.req.header('cf-access-jwt-assertion'));
      if (verdict.kind !== 'owner') {
        const refusal = ACCESS_REFUSALS[verdict.kind];
        ctx.logger?.info({ outcome: verdict.kind, status: refusal.status }, 'access exchange');
        return c.json({ error: refusal.error }, refusal.status);
      }
      ctx.logger?.info({ outcome: verdict.kind, status: 200 }, 'access exchange');
      const session = issueBrowserSession(ctx.db, 'external', null, undefined, verdict.expiresAt);
      setAuthCookie(
        c,
        session.token,
        requestIsSecure(c, ctx.webOrigin, ctx.trustedProxies),
        session.expiresAt,
      );
      return c.json({ ok: true });
    })
    .get('/api/auth/clerk/config', (c) => {
      c.header('cache-control', 'no-store');
      const base: ClerkAuthConfigResponse =
        ctx.clerkAuth == null
          ? { enabled: false, publishableKey: null, issuer: null }
          : {
              enabled: true,
              publishableKey: ctx.clerkAuth.publishableKey,
              issuer: ctx.clerkAuth.issuer,
            };
      if (c.req.query('gate') !== '1') return c.json(base);

      let authenticated = ctx.authToken === null || c.get('callerAuth') !== undefined;
      if (!authenticated) {
        const cookie = getCookie(c, AUTH_COOKIE);
        if (cookie !== undefined && cookie !== '') {
          const resolved = resolveBrowserSession(ctx.db, cookie);
          if (resolved !== null) {
            if (resolved.kind === 'owner' || resolved.kind === 'external') {
              authenticated = true;
            } else if (
              resolved.kind === 'device' &&
              resolved.deviceId !== null &&
              pairedDeviceExists(ctx.db, resolved.deviceId)
            ) {
              authenticated = true;
            }
          }
        }
      }
      if (!authenticated && ctx.authToken !== null) {
        const match = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '');
        const provided = match?.[1] ?? null;
        if (
          provided !== null &&
          (matchesAuthToken(ctx.authToken, provided) ||
            pairedDeviceIdOfToken(ctx.db, provided) !== null)
        ) {
          authenticated = true;
        }
      }
      return c.json({ ...base, authenticated, passwordSet: hasOwnerPassword(ctx.homeDir) });
    })
    .post(OWNER_PASSWORD_PATH, zodJson(ownerPasswordSignInBodySchema), (c) => {
      if (ctx.authToken === null) return c.json({ error: 'sign-in is off on this server' }, 409);
      const body = c.req.valid('json');
      if (!hasOwnerPassword(ctx.homeDir)) {
        return c.json({ error: 'no sign-in password is set', code: 'password-not-set' }, 409);
      }
      const peer = requestPeerOf(c, ctx.trustedProxies);
      const now = nowMs();
      if (passwordAttempts.blocked(peer, now)) {
        return c.json({ error: 'too many attempts; wait and retry', code: 'rate-limited' }, 429);
      }
      if (!verifyOwnerPassword(ctx.homeDir, body.password)) {
        passwordAttempts.fail(peer, now);
        ctx.logger?.info({ outcome: 'wrong-password', status: 401 }, 'password sign-in');
        return c.json({ error: 'wrong password', code: 'wrong-password' }, 401);
      }
      passwordAttempts.clear(peer);
      ctx.logger?.info({ outcome: 'owner', status: 204 }, 'password sign-in');
      const session = issueBrowserSession(ctx.db, 'external', null);
      setAuthCookie(
        c,
        session.token,
        requestIsSecure(c, ctx.webOrigin, ctx.trustedProxies),
        session.expiresAt,
      );
      return c.body(null, 204);
    })
    .post(DEVICE_TOKEN_PATH, async (c) => {
      c.header('cache-control', 'no-store');
      const site = c.req.header('sec-fetch-site');
      const origin = c.req.header('origin');
      const expectedOrigin = requestOrigin(c, ctx.webOrigin, ctx.trustedProxies);
      if (
        c.req.header(BROWSER_AUTH_HEADER) !== '1' ||
        (site !== undefined && site !== 'same-origin' && site !== 'none') ||
        (origin !== undefined && origin !== expectedOrigin)
      ) {
        return c.json({ error: 'same-origin proof required' }, 403);
      }
      if (ctx.authToken === null) {
        return c.json({ error: 'pairing needs token auth, which is turned off' }, 409);
      }
      if (!hasRoomForDevice(ctx.db)) {
        return c.json({ error: 'paired device limit reached' }, 409);
      }
      let parsedName: string | undefined;
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        let raw: unknown;
        try {
          raw = JSON.parse(rawText);
        } catch {
          return c.json({ error: 'invalid JSON body' }, 400);
        }
        const parsed = mintDeviceTokenBodySchema.safeParse(raw);
        if (!parsed.success) {
          return c.json({ error: parsed.error.issues[0]?.message ?? 'invalid request body' }, 400);
        }
        parsedName = parsed.data.name;
      }
      const name = parsedName ?? 'Cairn Desktop';
      const created = createPairedDevice(ctx.db, { teamId: ctx.team.id, name });
      const session = issueBrowserSession(ctx.db, 'device', created.device.id);
      setAuthCookie(
        c,
        session.token,
        requestIsSecure(c, ctx.webOrigin, ctx.trustedProxies),
        session.expiresAt,
      );
      ctx.logger?.info(
        { outcome: 'minted', deviceId: created.device.id, status: 201 },
        'device token mint',
      );
      return c.json({ token: created.token, deviceId: created.device.id }, 201);
    })
    .get(OWNER_PASSWORD_SETTING_PATH, (c) => {
      c.header('cache-control', 'no-store');
      const state: OwnerPasswordState = {
        available: ctx.authToken !== null,
        set: hasOwnerPassword(ctx.homeDir),
      };
      return c.json(state);
    })
    .put(OWNER_PASSWORD_SETTING_PATH, zodJson(ownerPasswordSetBodySchema), (c) => {
      c.header('cache-control', 'no-store');
      if (ctx.authToken === null) return c.json({ error: 'sign-in is off on this server' }, 409);
      const body = c.req.valid('json');
      const cookie = getCookie(c, AUTH_COOKIE);
      const callerHasExternalSession =
        cookie !== undefined && resolveBrowserSession(ctx.db, cookie)?.kind === 'external';
      writeOwnerPassword(ctx.homeDir, body.password);
      revokeAllExternalBrowserSessions(ctx.db);
      if (callerHasExternalSession) {
        const session = issueBrowserSession(ctx.db, 'external', null);
        setAuthCookie(
          c,
          session.token,
          requestIsSecure(c, ctx.webOrigin, ctx.trustedProxies),
          session.expiresAt,
        );
      }
      return c.body(null, 204);
    })
    .post('/api/auth/clerk', async (c) => {
      c.header('cache-control', 'no-store');
      if (ctx.clerkAuth == null) return c.json({ error: 'Not found' }, 404);
      const site = c.req.header('sec-fetch-site');
      if (
        c.req.header(BROWSER_AUTH_HEADER) !== '1' ||
        (site !== undefined && site !== 'same-origin' && site !== 'none')
      ) {
        return c.json({ error: 'same-origin proof required' }, 403);
      }
      const origin = c.req.header('origin');
      if (origin !== undefined && origin !== requestOrigin(c, ctx.webOrigin, ctx.trustedProxies)) {
        return c.json({ error: 'same-origin proof required' }, 403);
      }
      const match = /^Bearer\s+(.+)$/i.exec(c.req.header('authorization') ?? '');
      const verdict = await ctx.clerkAuth.verify(match?.[1]);
      if (verdict.kind !== 'owner') {
        const refusal = CLERK_REFUSALS[verdict.kind];
        ctx.logger?.info({ outcome: verdict.kind, status: refusal.status }, 'clerk auth exchange');
        return c.json({ error: refusal.error }, refusal.status);
      }
      ctx.logger?.info({ outcome: verdict.kind, status: 200 }, 'clerk auth exchange');
      const session = issueBrowserSession(ctx.db, 'external', null);
      setAuthCookie(
        c,
        session.token,
        requestIsSecure(c, ctx.webOrigin, ctx.trustedProxies),
        session.expiresAt,
      );
      return c.json({ ok: true });
    })
    .post('/api/auth/signout', (c) => {
      c.header('cache-control', 'no-store');
      const site = c.req.header('sec-fetch-site');
      if (
        c.req.header(BROWSER_AUTH_HEADER) !== '1' ||
        (site !== undefined && site !== 'same-origin' && site !== 'none')
      ) {
        return c.json({ error: 'same-origin proof required' }, 403);
      }
      const token = getCookie(c, AUTH_COOKIE);
      if (token !== undefined && token !== '') revokeBrowserSession(ctx.db, token);
      if (c.req.query('all') === '1' && c.get('callerAuth') !== undefined) {
        revokeAllExternalBrowserSessions(ctx.db);
      }
      clearAuthCookie(c, requestIsSecure(c, ctx.webOrigin, ctx.trustedProxies));
      return c.body(null, 204);
    })
    .post('/api/auth/stream-ticket', (c) => {
      const deviceId = pairedDeviceIdOf(c);
      const auth = c.get('callerAuth');
      if (ctx.authToken !== null && auth === undefined && deviceId === null) {
        return c.json({ error: 'Unauthorized' }, 401);
      }
      const ticket = ctx.streamTickets.issue(
        deviceId !== null
          ? { kind: 'device', deviceId }
          : auth !== undefined
            ? { kind: auth.via === 'access' ? 'external' : 'owner', deviceId: null }
            : { kind: 'owner', deviceId: null },
      );
      c.header('cache-control', 'no-store');
      return c.json({ ...ticket, transport: 'websocket' });
    });

  const serverRoutes = new Hono()
    .get('/api/user/me', (c) => c.json(ctx.user))
    .patch('/api/user/me', zodJson(patchUserBodySchema), (c) => {
      const body = c.req.valid('json');
      if (body.displayName !== undefined) {
        ctx.db
          .update(user)
          .set({ displayName: body.displayName, displayNameEdited: true })
          .where(eq(user.id, ctx.user.id))
          .run();
        ctx.user.displayName = body.displayName;
      }
      if (body.locale !== undefined) {
        ctx.db.update(user).set({ locale: body.locale }).where(eq(user.id, ctx.user.id)).run();
        ctx.user.locale = body.locale;
      }
      return c.json(ctx.user);
    })
    .get('/api/local-api', (c) => {
      c.header('cache-control', 'no-store');
      if (ctx.localApi === undefined) {
        return c.json({
          enabled: false,
          running: false,
          url: null,
          envControlled: false,
          stateDir: `${ctx.homeDir}/local-api`,
        });
      }
      return c.json(ctx.localApi.status());
    })
    .put('/api/local-api', zodJson(putLocalApiBodySchema), async (c) => {
      c.header('cache-control', 'no-store');
      if (
        getCookie(c, AUTH_COOKIE) !== undefined &&
        !sameOriginPageWrite(c, ctx.webOrigin, ctx.trustedProxies)
      ) {
        return c.body(null, 403);
      }
      if (ctx.localApi === undefined) {
        throw new HttpError(503, 'Local scripts API is not available on this server.');
      }
      const body = c.req.valid('json');
      return c.json(await ctx.localApi.setEnabled(body.enabled));
    })
    .get('/api/server/deploy', (c) => c.json(readDeployStatus(ctx.deployRecordPath)))
    .get('/api/server/version', (c) => {
      c.header('cache-control', 'no-store');
      const schemaVersion = c.req.query('schema') === '2' ? 2 : 1;
      return c.json(
        buildServerVersionResponse({
          db: ctx.db,
          homeDir: ctx.homeDir,
          deployRecordPath: ctx.deployRecordPath,
          now: ctx.hostUpdate?.now?.(),
          schemaVersion,
          latestRelease: ctx.releaseWatcher?.latestRelease() ?? null,
        }),
      );
    })
    .post('/api/server/update', async (c) => {
      c.header('cache-control', 'no-store');
      const raw = await jsonBody(c);
      const body = parseWith(serverUpdateRequestBodySchema, raw ?? {}, 'body');
      const result = await requestHostUpdate({
        homeDir: ctx.homeDir,
        targetVersion: body.targetVersion,
        force: body.force,
        origin: 'manual',
        hostUpdate: ctx.hostUpdate,
      });
      return c.json(result, result.accepted ? 202 : 200);
    })
    .get('/api/server/host-migration/status', (c) => {
      c.header('cache-control', 'no-store');
      return c.json(readHostMigrationStatus(ctx));
    })
    .post('/api/server/host-migration/export', async (c) => {
      c.header('cache-control', 'no-store');
      const { bundlePath, cleanup } = await exportHostMigrationBundle(ctx);
      try {
        const bytes = readFileSync(bundlePath);
        return new Response(bytes, {
          status: 200,
          headers: {
            'content-type': 'application/gzip',
            'content-disposition': 'attachment; filename="cairn-host-migration.tar.gz"',
            'cache-control': 'no-store',
          },
        });
      } finally {
        cleanup();
      }
    })
    .post('/api/server/host-migration/import', async (c) => {
      c.header('cache-control', 'no-store');
      const bytes = Buffer.from(await c.req.arrayBuffer());
      const enrollRunnerName =
        c.req.query('enrollRunnerName') ?? c.req.header('x-cairn-enroll-runner-name');
      const enrollRunnerHostKey = c.req.query('enrollRunnerHostKey') ?? undefined;
      const enrollRunnerOsPlatform = c.req.query('enrollRunnerOsPlatform') ?? undefined;
      const enrollRunner = enrollRunnerName
        ? {
            name: enrollRunnerName,
            ...(enrollRunnerHostKey ? { hostKey: enrollRunnerHostKey } : {}),
            ...(enrollRunnerOsPlatform ? { osPlatform: enrollRunnerOsPlatform } : {}),
          }
        : undefined;
      const result = await importHostMigrationBundle(ctx, bytes, { enrollRunner });
      return c.json(result);
    })
    .post('/api/server/host-migration/move', zodJson(hostMigrationMoveBodySchema), async (c) => {
      c.header('cache-control', 'no-store');
      const body = c.req.valid('json');
      const result = await moveHostMigration(ctx, body);
      if (result.moved && body.stopLocalAfterResponse) {
        ctx.scheduleLocalStop?.();
      }
      return c.json(result);
    })
    .delete(
      '/api/server/host-migration/local-data',
      zodJson(hostMigrationDeleteBodySchema),
      async (c) => {
        c.header('cache-control', 'no-store');
        const body = c.req.valid('json');
        return c.json(deleteLocalHostMigrationData(ctx, body.confirm));
      },
    );

  setNotificationVapidKeys(ctx.db, ctx.vapidKeys ?? null);
  const notificationDeps = {
    db: ctx.db,
    hub: ctx.hub,
    user: ctx.user,
    vapidKeys: ctx.vapidKeys,
  };

  const teamCoreRoutes = new Hono()
    .get('/api/instance', conditionalGet(), (c) => {
      const row = ctx.db.select().from(team).where(eq(team.id, ctx.team.id)).get();
      return c.json({
        instance: row === undefined ? null : toTeamRecord(row),
        singleUser: true,
      });
    })
    .get('/api/release/desktop', async (c) => {
      const fallbackUrl = 'https://github.com/xiechimon/cairn/releases/latest';
      const repo = process.env.CAIRN_DESKTOP_RELEASE_REPO?.trim() || 'xiechimon/cairn';
      const apiBase =
        process.env.CAIRN_DESKTOP_RELEASE_API_BASE?.trim() || 'https://api.github.com';
      try {
        const res = await fetch(`${apiBase}/repos/${repo}/releases/latest`, {
          headers: { accept: 'application/vnd.github+json', 'user-agent': 'cairn-server' },
          signal: AbortSignal.timeout(4_000),
        });
        if (!res.ok) {
          return c.json({
            available: false,
            tag: null,
            version: null,
            publishedAt: null,
            releaseUrl: fallbackUrl,
            assets: [],
          });
        }
        const data = (await res.json()) as {
          tag_name?: string;
          published_at?: string;
          html_url?: string;
          assets?: Array<{ name?: string; browser_download_url?: string; size?: number }>;
        };
        const tag = typeof data.tag_name === 'string' ? data.tag_name : null;
        const version = tag?.replace(/^desktop-v/, '').replace(/^v/, '') ?? null;
        const assets = Array.isArray(data.assets)
          ? data.assets
              .filter(
                (a): a is { name: string; browser_download_url: string; size?: number } =>
                  typeof a?.name === 'string' && typeof a?.browser_download_url === 'string',
              )
              .map((a) => ({
                name: a.name,
                url: a.browser_download_url,
                ...(typeof a.size === 'number' ? { size: a.size } : {}),
              }))
          : [];
        return c.json({
          available: tag !== null && assets.length > 0,
          tag,
          version,
          publishedAt: typeof data.published_at === 'string' ? data.published_at : null,
          releaseUrl: typeof data.html_url === 'string' ? data.html_url : fallbackUrl,
          assets,
        });
      } catch {
        return c.json({
          available: false,
          tag: null,
          version: null,
          publishedAt: null,
          releaseUrl: fallbackUrl,
          assets: [],
        });
      }
    })
    .get('/api/teams', conditionalGet(), (c) => {
      const row = ctx.db.select().from(team).where(eq(team.id, ctx.team.id)).get();
      return c.json(row === undefined ? [] : [toTeamRecord(row)]);
    })
    .post('/api/teams', () => {
      throw new HttpError(
        409,
        'Cairn runs in single-user mode and does not support creating multiple teams.',
      );
    })
    .patch('/api/teams/:id', async (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      const raw = (await jsonBody(c)) as Record<string, unknown> | undefined;
      if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
        throw new HttpError(400, 'invalid team settings payload');
      }
      const allowedKeys = new Set(['accountSwitchRunningSessions', 'automaticAccountSwitching']);
      for (const key of Object.keys(raw ?? {})) {
        if (!allowedKeys.has(key)) {
          throw new HttpError(400, `unknown or retired team setting: ${key}`);
        }
      }
      if (raw?.accountSwitchRunningSessions !== undefined) {
        const policy = raw.accountSwitchRunningSessions;
        if (policy !== 'ask' && policy !== 'restart' && policy !== 'keep') {
          throw new HttpError(400, 'accountSwitchRunningSessions must be ask, restart, or keep');
        }
        ctx.db
          .update(team)
          .set({ accountSwitchRunningSessions: policy })
          .where(eq(team.id, id))
          .run();
      }
      if (raw?.automaticAccountSwitching !== undefined) {
        if (typeof raw.automaticAccountSwitching !== 'boolean') {
          throw new HttpError(400, 'automaticAccountSwitching must be a boolean');
        }
        ctx.db
          .update(team)
          .set({ automaticAccountSwitching: raw.automaticAccountSwitching })
          .where(eq(team.id, id))
          .run();
        noteAutomaticAccountSwitchingChanged(id, raw.automaticAccountSwitching);
      }
      const updated = ctx.db.select().from(team).where(eq(team.id, id)).get();
      if (!updated) throw new HttpError(404, `team ${id} not found`);
      return c.json(toTeamRecord(updated));
    })
    .get('/api/teams/:id/model-routing', conditionalGet(), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      return c.json(getModelRouting(ctx.db, id));
    })
    .get('/api/teams/:id/routing-settings', conditionalGet(), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      return c.json(readTeamRoutingSettings(ctx, id));
    })
    .get('/api/teams/:id/usage/daily', conditionalGet(), zodQuery(dailyUsageQuerySchema), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      const { days, tz } = c.req.valid('query');
      return c.json(dailyUsage(ctx.db, id, { days, tz, now: Date.now() }));
    })
    .get('/api/teams/:id/usage/conversations', conditionalGet(), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      return c.json(conversationUsage(ctx.db, id));
    })
    .get('/api/teams/:id/top-models', conditionalGet(), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      return c.json(readTopModels(ctx.db, id, ctx.logger));
    })
    .put('/api/teams/:id/top-models', zodJson(putTopModelsBodySchema), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      if (!sameOriginPageWrite(c, ctx.webOrigin, ctx.trustedProxies)) {
        throw new HttpError(
          403,
          'frequently used models can only be changed by a person in Settings > Model',
        );
      }
      const body = c.req.valid('json');
      const current = readTopModels(ctx.db, id);
      if (body.updatedAt !== undefined && body.updatedAt !== current.updatedAt) {
        throw new HttpError(409, t('http.top_models.stale'));
      }
      const written = writeTopModels(ctx.db, id, body.models);
      ctx.hub.publish(id, () => ({ type: 'reconcile', teamId: id }));
      return c.json(written);
    })
    .patch('/api/teams/:id/routing-rules/:use', zodJson(patchRoutingRuleBodySchema), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      const use = parseWith(routeUseSchema, c.req.param('use'), 'use');
      const body = c.req.valid('json');
      const beforeCoordinator = use === 'coordinator' ? coordinatorProfile(ctx.db, id) : null;
      const saved = upsertRoutingRule(ctx.db, id, use, body);
      if (use === 'coordinator') {
        const afterCoordinator = coordinatorProfile(ctx.db, id);
        const nextProvider = afterCoordinator?.provider ?? saved.provider;
        const nextModelId = afterCoordinator?.modelId ?? saved.modelId;
        if (
          beforeCoordinator?.provider !== nextProvider ||
          beforeCoordinator?.modelId !== nextModelId
        ) {
          releaseParkedCoordinatorSteps(
            {
              db: ctx.db,
              hub: ctx.hub,
              convHub: ctx.convHub,
              machineHub: ctx.machineHub,
            },
            id,
          );
        }
      }
      return c.json(saved);
    })
    .patch('/api/teams/:id/work-policies/:use', zodJson(patchWorkPolicyBodySchema), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      const use = parseWith(policyUseSchema, c.req.param('use'), 'use');
      const body = c.req.valid('json');
      const known: typeof body = { ...body };
      if (body.skillsAllowlist != null) {
        known.skillsAllowlist = filterKnownSkillIds(ctx, body.skillsAllowlist);
      }
      if (body.defaultSkill != null) {
        known.defaultSkill = filterKnownSkillIds(ctx, [body.defaultSkill])[0] ?? null;
      }
      return c.json(upsertWorkPolicy(ctx.db, id, use, known));
    })
    .get('/api/teams/:id/members', conditionalGet(), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      const rows: TeamMember[] = [
        {
          id: `member-${ctx.user.id}`,
          teamId: id,
          actorId: ctx.user.id,
          memberType: 'user',
          actor: ctx.user,
        },
      ];
      return c.json(rows);
    })
    .get('/api/teams/:id/notifications', conditionalGet(), (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      return c.json({ unreadThreadIds: listUnreadEntityIds(notificationDeps, id) });
    })
    .post('/api/teams/:id/notifications/:entityId/read', (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      return c.json(markNotificationRead(notificationDeps, id, c.req.param('entityId')));
    })
    .post('/api/teams/:id/notifications/:entityId/unread', (c) => {
      const id = requireTeam(ctx, c.req.param('id'));
      return c.json(markNotificationUnread(notificationDeps, id, c.req.param('entityId')));
    })
    .post(
      '/api/teams/:id/notifications/:entityId/delivery-failed',
      zodJson(deliveryFailedBodySchema),
      (c) => {
        const id = requireTeam(ctx, c.req.param('id'));
        const body = c.req.valid('json');
        const result = handleDeliveryFailed(
          notificationDeps,
          id,
          c.req.param('entityId'),
          body.deliveryId,
        );
        if (!result.handled) return c.json({ error: 'stale delivery' }, 409);
        return c.json({ ok: true });
      },
    )
    .get('/api/teams/:id/stream', (c) => {
      const teamId = requireTeam(ctx, c.req.param('id'));
      return openSseStream(c, async (stream) => {
        const conn = createSerialConnection<string>(
          (data, seq) => stream.writeSSE({ data, id: String(seq) }),
          { onOverflow: () => stream.abort() },
        );
        const held = new Promise<void>((resolve) => {
          stream.onAbort(() => resolve());
        });
        const stop = startTeamStreamSession(ctx, {
          teamId,
          deviceId: pairedDeviceIdOf(c),
          conn,
          abort: () => stream.abort(),
        });
        await held.finally(stop);
      });
    })
    .put(
      '/api/streams/:connectionId/conversations',
      zodJson(streamConversationsBodySchema),
      (c) => {
        const body = c.req.valid('json');
        const session = streamSessions.get(c.req.param('connectionId'));
        if (session === undefined || session.deviceId !== pairedDeviceIdOf(c)) {
          return c.json({ error: 'unknown stream connection' }, 404);
        }
        requireTeam(ctx, session.teamId);
        if (body.revision === undefined && session.revision !== undefined) {
          return c.json({ error: 'revision required for this stream connection' }, 409);
        }
        const conversationIds = body.conversationIds.filter((id) => {
          const owner = conversationTeamId(ctx.db, id);
          return owner === undefined || owner === session.teamId;
        });
        const revision = streamSessions.setConversations(
          session,
          conversationIds,
          ctx.convHub,
          body.revision,
        );
        if (session.closed) return c.json({ error: 'unknown stream connection' }, 404);
        return revision === undefined ? c.body(null, 204) : c.json({ revision });
      },
    );

  return new Hono().route('/', authRoutes).route('/', serverRoutes).route('/', teamCoreRoutes);
}

export function registerCoreRoutes(app: Hono, ctx: AppContext): void {
  app.route('/', createCoreRoutes(ctx));
}
