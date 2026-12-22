import {
  computerCallIdSchema,
  gitReceiptDelivered,
  gitReceiptOfEpoch,
  isServerVersionNewer,
  machineAccountChangeReplySchema,
  machineAccountLoginEventBodySchema,
  machineAccountSyncEventBodySchema,
  machineCredentialBindBodySchema,
  machineCredentialChallengeBodySchema,
  machineCredentialTokenBodySchema,
  machineEnrollBodySchema,
  machineEnrollConfirmBodySchema,
  machineEnrollPollBodySchema,
  machineEnrollStartBodySchema,
  machineModelCheckReplySchema,
  machineOfflineBodySchema,
  machineOutsideUsageBodySchema,
  machinePresenceBodySchema,
  machineSyncPayloadSchema,
  machineToolResultBodySchema,
  machineWorkspaceFileRawErrorSchema,
  machineWorkspaceFileReplySchema,
  machineWorkspaceReclaimResponseSchema,
  machineWorkspaceTestMergeReplySchema,
  parseReportedCapabilities,
  parseStoredCapabilities,
  runnerNeedsUpdate,
  runnerNeedsVersionUpdate,
  WORKSPACE_FILE_RAW_LIMIT,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import type { AppContext } from '../context.js';
import { machine, type machine as machineTable, mcpConnector, session } from '../db/schema.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import { forwardedOrigin } from '../lib/forwarded-origin.js';
import { peerHostOf } from '../lib/peer-host.js';
import {
  forwardedHostFor,
  isDirectLoopbackPeer,
  isTrustedProxyPeer,
  requestPeerOf,
} from '../lib/request-origin.js';
import { openSseStream } from '../lib/sse-headers.js';
import { isAuthenticatedCaller } from '../lib/token-auth.js';
import { sweepCoordinatorQuotaRetries } from '../services/coordinator/coordinator-quota-resume.js';
import {
  brokerConnectorFetch,
  connectorEndpointBySlug,
  mcpConnectorDepsOf,
  openConnectorHeaders,
  refreshMcpConnectorToken,
} from '../services/integrations/mcp-servers.js';
import {
  computeSyncRevision,
  ingestMachineSyncReport,
} from '../services/integrations/skills-sync.js';
import { redeemBrowserSecretGrant } from '../services/machines/browser-vault.js';
import { getTeamDesiredHarnessVersions } from '../services/machines/desired-harness-versions.js';
import { receiveMachineAccountLoginEvent } from '../services/machines/machine-account-login.js';
import {
  findMachineByBearer,
  isDevicePublicKey,
  isMachineAccessToken,
  mintMachineAccessToken,
  newMachineChallenge,
  provenDeviceKey,
  redeemMachineChallenge,
} from '../services/machines/machine-credential.js';
import {
  confirmEnrollment,
  createEnrollment,
  pollEnrollment,
  publishEnrollmentsChanged,
  publishEnrollmentsChangedAtExpiry,
} from '../services/machines/machine-enrollment.js';
import { acceptMachineToolResult } from '../services/machines/machine-tool-calls.js';
import {
  listReclaimableArchivedProjects,
  listReclaimableMachineWorkspaces,
} from '../services/machines/machine-workspaces.js';
import {
  enrollMachine,
  findApiKeyByPlain,
  machineRunningCount,
  markConnected,
  markOffline,
  markPresence,
  toMachineRecord,
} from '../services/machines/machines.js';
import { acceptRunnerAccountChange } from '../services/machines/runner-account-changes.js';
import { publishLinkedTodo } from '../services/machines/runner-offline.js';
import { readRunnerPackages } from '../services/machines/runner-packages.js';
import { acceptRunnerReply } from '../services/machines/runner-replies.js';
import {
  drainQueuedOarFollowupsForMachine,
  reconcileOarWorkerPresence,
  resendUnconfirmedOarWorkerInputsForMachine,
  resumeParkedOarWorkersForMachine,
} from '../services/oar/oar-worker-dispatch.js';
import { syncOarWorkerTodoStatus } from '../services/oar/oar-worker-todo-sync.js';
import { activeTeamGithubRepos } from '../services/projects/git.js';
import {
  receiveMachineAccountSyncEvent,
  reconcileAccountSyncsForRunner,
} from '../services/providers/account-sync.js';
import { storeOutsideUsage } from '../services/providers/outside-usage.js';
import {
  reconcileTeamLiveRunnerQuotaStates,
  sweepQuotaWaitSteps,
} from '../services/providers/quota-wait.js';
import { readServerVersionInfo } from '../services/system/server-version.js';
import { localeOfTeam } from '../services/system/user-locale.js';
import {
  acceptWorkspaceFile,
  acceptWorkspaceFileRawError,
  acceptWorkspaceFileRawStream,
} from '../services/tasks/workspace-file-read.js';
import { acceptWorkspaceTestMerge } from '../services/tasks/workspace-test-merge.js';
import { githubAppOf, jsonBody, zodJson } from './helpers.js';
import { registerMachineOarRuntimeRoutes } from './oar-runtimes.js';
import {
  oarStreamStoreOf,
  oarWorkerDispatchOf,
  oarWorkerTodoSyncDepsOf,
  registerMachineOarStreamRoutes,
} from './oar-streams.js';

function resumeAndPublishQueuedWorkers(ctx: AppContext, teamId: string, machineId: string): void {
  const queuedIds = ctx.db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'worker'),
        eq(session.status, 'parked_offline'),
        isNull(session.machineId),
      ),
    )
    .all()
    .map((entry) => entry.id);
  const resumed = resumeParkedOarWorkersForMachine(oarWorkerDispatchOf(ctx), machineId);
  if (resumed <= 0) return;
  for (const sessionId of queuedIds) {
    const current = ctx.db
      .select({ status: session.status })
      .from(session)
      .where(eq(session.id, sessionId))
      .get();
    if (current !== undefined && current.status !== 'parked_offline') {
      publishLinkedTodo(ctx, sessionId);
    }
  }
  ctx.hub.publish(teamId, () => ({ type: 'session.updated' }));
}

function resolvePresenceTargetVersion(
  latestRelease: string | null,
  serverVersion: string | null,
): string | null {
  if (latestRelease !== null && serverVersion !== null) {
    return isServerVersionNewer(latestRelease, serverVersion) ? latestRelease : serverVersion;
  }
  return latestRelease ?? serverVersion;
}

function presenceUpdateFor(
  ctx: AppContext,
  row: typeof machineTable.$inferSelect,
  reportedCapabilities: unknown,
): { targetVersion: string; required?: boolean } | undefined {
  const effectiveCaps =
    (reportedCapabilities !== undefined
      ? parseReportedCapabilities(reportedCapabilities)
      : undefined) ?? parseStoredCapabilities(row.capabilities);
  if (effectiveCaps == null) return undefined;
  const autoUpdate = effectiveCaps.runnerAutoUpdate;
  if (autoUpdate?.supported !== true || autoUpdate.state === 'unsupported') return undefined;
  const serverVersion = readServerVersionInfo({ deployRecordPath: ctx.deployRecordPath }).version;
  const packages = readRunnerPackages(ctx.runnerPackagesDir);
  const latestRunner =
    (packages.ok ? packages.manifest.version : null) ??
    ctx.releaseWatcher?.latestRunnerRelease?.() ??
    null;
  const targetVersion =
    latestRunner ??
    resolvePresenceTargetVersion(ctx.releaseWatcher?.latestRelease() ?? null, serverVersion);
  if (targetVersion === null) return undefined;
  if (autoUpdate.state === 'rolled-back' && autoUpdate.failedVersion === targetVersion) {
    return undefined;
  }
  if (effectiveCaps.runnerReleaseVersion === targetVersion) return undefined;
  if (!runnerNeedsVersionUpdate(effectiveCaps, targetVersion)) return undefined;
  return runnerNeedsUpdate(effectiveCaps) ? { targetVersion, required: true } : { targetVersion };
}

type MachineRow = typeof machineTable.$inferSelect;

declare module 'hono' {
  interface ContextVariableMap {
    authenticatedMachineId: string;
  }
}

function bearer(c: Context): string | null {
  const header = c.req.header('authorization');
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !value) return null;
  return value;
}

function unauthorized(): HttpError {
  return new HttpError(401, 'unauthorized');
}

function enrollOrigin(c: Context, trustedProxies?: ReadonlySet<string>): string {
  const configured = process.env.CAIRN_WEB_ORIGIN?.trim();
  if (configured !== undefined && configured !== '') {
    try {
      return new URL(configured).origin;
    } catch {}
  }
  return originOf(c, trustedProxies);
}

function originOf(c: Context, trustedProxies?: ReadonlySet<string>): string {
  return forwardedOrigin({
    url: c.req.url,
    trustedProxy: isTrustedProxyPeer(c, trustedProxies),
    proto: c.req.header('x-forwarded-proto'),
    host: forwardedHostFor(c.req.header('host'), c.req.header('x-forwarded-host')),
  });
}

function machineStillAuthorized(
  ctx: Pick<AppContext, 'db' | 'secretBox'>,
  token: string,
  machineId: string,
): boolean {
  return (
    findMachineByBearer(ctx.db, ctx.secretBox, token, { allowExpired: true })?.id === machineId
  );
}

export function registerMachineAuth(app: Hono, ctx: Pick<AppContext, 'db' | 'secretBox'>): void {
  app.use('/api/machine/*', async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith('/api/machine/enroll') || path.startsWith('/api/machine/credential/')) {
      return next();
    }
    const token = bearer(c);
    if (!token) throw unauthorized();
    const row = findMachineByBearer(ctx.db, ctx.secretBox, token);
    if (!row) throw unauthorized();
    c.set('authenticatedMachineId', row.id);
    await next();
    if (!machineStillAuthorized(ctx, token, row.id)) throw unauthorized();
  });
}

export function createMachineRoutes(ctx: AppContext) {
  const machineSub = new Hono();
  registerMachineOarStreamRoutes(machineSub, ctx);
  registerMachineOarRuntimeRoutes(machineSub, ctx);
  const deps = {
    ...githubAppOf(ctx),
    db: ctx.db,
    hub: ctx.hub,
    machineHub: ctx.machineHub,
    box: ctx.secretBox,
    user: ctx.user,
    vapidKeys: ctx.vapidKeys,
    reposDir: ctx.reposDir,
    attachmentsDir: ctx.attachmentsDir,
    skillsDir: ctx.skillsDir,
    dataDir: ctx.dataDir,
    convHub: ctx.convHub,
    oauthClient: ctx.oauthClient,
    ...(ctx.mcpGithubApp !== undefined ? { githubApp: ctx.mcpGithubApp } : {}),
    ...(ctx.githubFetch !== undefined ? { githubFetch: ctx.githubFetch } : {}),
    ...(ctx.githubBaseFetch !== undefined ? { githubBaseFetch: ctx.githubBaseFetch } : {}),
    ...(ctx.oauthFetch !== undefined ? { oauthFetch: ctx.oauthFetch } : {}),
    ...(ctx.mcpFetch !== undefined ? { mcpFetch: ctx.mcpFetch } : {}),
    mcpOAuthState: ctx.mcpOAuthState,
    oarWorkers: () => oarWorkerDispatchOf(ctx),
  };

  const me = (c: Context): MachineRow => {
    const token = bearer(c);
    const row = token ? findMachineByBearer(ctx.db, ctx.secretBox, token) : undefined;
    if (!row) throw unauthorized();
    return row;
  };

  const executeMachineCommand = async <T, R>(
    c: Context,
    read: () => Promise<T>,
    execute: (row: MachineRow, body: T) => R,
  ) => {
    const token = bearer(c) ?? '';
    const row = me(c);
    const body = await read();
    if (!machineStillAuthorized(ctx, token, row.id)) throw unauthorized();
    return await execute(row, body);
  };

  const sub1 = new Hono().post('/api/machine/enroll', async (c) => {
    const key = bearer(c);
    const keyRow = key ? findApiKeyByPlain(ctx.db, key) : undefined;
    if (!keyRow) throw unauthorized();
    if (!keyRow.machineAccess) throw new HttpError(403, 'api key cannot enroll machines');
    const body = parseWith(machineEnrollBodySchema, await jsonBody(c), 'body');
    if (body.teamId !== keyRow.teamId) throw unauthorized();
    const provenKey = provenDeviceKey(ctx.secretBox, body);
    const result = enrollMachine(deps, {
      keyId: keyRow.id,
      teamId: body.teamId,
      name: body.name ?? 'machine',
      ...(body.cliVersion !== undefined ? { cliVersion: body.cliVersion } : {}),
      ...(body.claudeCode !== undefined ? { claudeCode: body.claudeCode } : {}),
      ...(body.capabilities !== undefined ? { capabilities: body.capabilities } : {}),
      ...(body.hostKey !== undefined ? { hostKey: body.hostKey } : {}),
      ...(body.legacyHostKeys !== undefined ? { legacyHostKeys: body.legacyHostKeys } : {}),
      ...(provenKey !== undefined ? { devicePublicKey: provenKey } : {}),
      serverUrl: originOf(c, ctx.trustedProxies),
    });
    return c.json(result);
  });

  const ENROLL_START_RATE_CAP = 20;
  const ENROLL_START_RATE_WINDOW_MS = 600_000;
  const ENROLL_START_PEER_CAP = 1_000;
  const enrollStartRates = new Map<string, number[]>();

  const sub2 = new Hono()
    .post('/api/machine/enroll/start', async (c) => {
      const now = Date.now();
      const peer = requestPeerOf(c, ctx.trustedProxies);
      const cutoff = now - ENROLL_START_RATE_WINDOW_MS;
      if (enrollStartRates.size >= ENROLL_START_PEER_CAP && !enrollStartRates.has(peer)) {
        for (const [trackedPeer, timestamps] of enrollStartRates) {
          const fresh = timestamps.filter((t) => t > cutoff);
          if (fresh.length === 0) enrollStartRates.delete(trackedPeer);
          else enrollStartRates.set(trackedPeer, fresh);
        }
        if (enrollStartRates.size >= ENROLL_START_PEER_CAP) {
          throw new HttpError(429, 'too many enrollment requests; wait and retry');
        }
      }
      const recent = (enrollStartRates.get(peer) ?? []).filter((t) => t > cutoff);
      if (recent.length >= ENROLL_START_RATE_CAP) {
        throw new HttpError(429, 'too many enrollment requests; wait and retry');
      }
      recent.push(now);
      enrollStartRates.delete(peer);
      enrollStartRates.set(peer, recent);

      const body = parseWith(machineEnrollStartBodySchema, await jsonBody(c), 'body');
      const created = createEnrollment(
        ctx.db,
        ctx.enrollments,
        {
          teamId: body.teamId ?? ctx.team.id,
          name: body.name,
          hostKey: body.hostKey,
          legacyHostKeys: body.legacyHostKeys,
          devicePublicKey: provenDeviceKey(ctx.secretBox, body),
          fromLocalHost: isDirectLoopbackPeer(c),
        },
        now,
      );
      const teamId = body.teamId ?? ctx.team.id;
      publishEnrollmentsChanged(ctx.hub, teamId);
      publishEnrollmentsChangedAtExpiry(ctx.hub, teamId);
      c.header('cache-control', 'no-store');
      return c.json({
        enrollId: created.enrollId,
        url: `${enrollOrigin(c, ctx.trustedProxies)}/app/machines/authorize?enroll=${created.enrollId}`,
        code: `${created.code.slice(0, 4)}-${created.code.slice(4)}`,
        pollSecret: created.pollSecret,
      });
    })

    .post('/api/machine/enroll/poll', async (c) => {
      c.header('cache-control', 'no-store');
      const body = parseWith(machineEnrollPollBodySchema, await jsonBody(c), 'body');
      return c.json(pollEnrollment(ctx.enrollments, body));
    })

    .post('/api/machine/enroll/confirm', zodJson(machineEnrollConfirmBodySchema), (c) => {
      c.header('cache-control', 'no-store');
      const body = c.req.valid('json');
      const machine = confirmEnrollment(deps, ctx.enrollments, {
        ...('enrollId' in body ? { enrollId: body.enrollId } : { code: body.code }),
        teamId: ctx.team.id,
        serverUrl: originOf(c, ctx.trustedProxies),
        ownerApproved: ctx.authToken === null || isAuthenticatedCaller(c),
        retireToken: body.retireToken,
      });
      publishEnrollmentsChanged(ctx.hub, ctx.team.id);
      return c.json({ machine });
    })

    .get('/api/machine/me', (c) => {
      const row = me(c);
      return c.json(toMachineRecord(row, machineRunningCount(deps.db, row.id)));
    })

    .get('/api/machine/locale', (c) => {
      me(c);
      return c.json({ locale: localeOfTeam(ctx.db) });
    })

    .post('/api/machine/presence', async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        async (row, decoded) => {
          const body = parseWith(machinePresenceBodySchema, decoded ?? {}, 'body');
          const admission = ctx.machineHub.admitPresence(row.id, body.connectionId);
          if (admission !== 'ignore') {
            markPresence(deps, row.id, body, admission === 'online');
          }
          if (body.syncHealth !== undefined) {
            ctx.db
              .update(machine)
              .set({ syncHealth: body.syncHealth })
              .where(eq(machine.id, row.id))
              .run();
            ctx.hub.publish(row.teamId, () => ({
              type: 'machine_presence',
              machineId: row.id,
              online: true,
            }));
          }
          if (admission !== 'ignore') {
            reconcileAccountSyncsForRunner(ctx, row.id);
            sweepCoordinatorQuotaRetries(
              { db: ctx.db, hub: ctx.hub, machineHub: ctx.machineHub, user: ctx.user },
              Date.now(),
            );
            if (reconcileTeamLiveRunnerQuotaStates(ctx.db, row.teamId)) {
              void sweepQuotaWaitSteps({
                db: ctx.db,
                hub: ctx.hub,
                convHub: ctx.convHub,
                machineHub: ctx.machineHub,
                user: ctx.user,
                vapidKeys: ctx.vapidKeys,
                store: oarStreamStoreOf(ctx),
                oarWorkers: () => oarWorkerDispatchOf(ctx),
              }).catch(() => {});
            }
          }
          const githubRepos = activeTeamGithubRepos(ctx.db, row.teamId);
          const update = presenceUpdateFor(ctx, row, body.capabilities);
          const reconcile =
            body.bootId !== undefined || body.held !== undefined
              ? reconcileOarWorkerPresence(oarWorkerDispatchOf(ctx), {
                  machineId: row.id,
                  ...(body.bootId !== undefined ? { bootId: body.bootId } : {}),
                  ...(body.held !== undefined ? { held: body.held } : {}),
                })
              : { actions: [] as const, interrupted: [] as const, unparked: [] as const };
          if (reconcile.unparked.length > 0) {
            for (const unparkedId of reconcile.unparked) {
              publishLinkedTodo(ctx, unparkedId);
            }
            ctx.hub.publish(row.teamId, () => ({ type: 'session.updated' }));
          }
          if (admission === 'online') {
            try {
              resumeAndPublishQueuedWorkers(ctx, row.teamId, row.id);
            } catch (error) {
              ctx.logger?.warn(
                { err: error, machineId: row.id },
                'failed to resume parked OAR workers on presence',
              );
            }
          }
          for (const lost of reconcile.interrupted) {
            try {
              await syncOarWorkerTodoStatus(
                oarWorkerTodoSyncDepsOf(ctx),
                { id: lost.sessionId, teamId: row.teamId, kind: 'worker' },
                lost.status,
                lost.status === 'completed' ? {} : { fromStatus: lost.fromStatus },
              );
            } catch (error) {
              ctx.logger?.warn(
                { err: error, machineId: row.id, sessionId: lost.sessionId },
                'failed to settle todo of an interrupted OAR worker on presence',
              );
            }
          }
          try {
            await resendUnconfirmedOarWorkerInputsForMachine(oarWorkerDispatchOf(ctx), row.id);
          } catch (error) {
            ctx.logger?.warn(
              { err: error, machineId: row.id },
              'failed to resend unconfirmed OAR worker inputs on presence',
            );
          }
          try {
            await drainQueuedOarFollowupsForMachine(oarWorkerDispatchOf(ctx), row.id);
          } catch (error) {
            ctx.logger?.warn(
              { err: error, machineId: row.id },
              'failed to drain queued OAR follow-ups on presence',
            );
          }
          const desiredHarnessVersions = getTeamDesiredHarnessVersions(ctx.db, row.teamId);
          const syncRevision = computeSyncRevision(
            { db: ctx.db, box: ctx.secretBox, skillsDir: ctx.skillsDir },
            row.teamId,
          );
          return c.json({
            ok: true as const,
            ...(githubRepos.length > 0 ? { githubRepos } : {}),
            ...(update !== undefined ? { update } : {}),
            ...(Object.keys(desiredHarnessVersions).length > 0 ? { desiredHarnessVersions } : {}),
            syncRevision,
            ...(reconcile.actions.length > 0 ? { actions: reconcile.actions } : {}),
          });
        },
      );
    })

    .post('/api/machine/sync', async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        async (row, decoded) => {
          const body = parseWith(machineSyncPayloadSchema, decoded ?? {}, 'body');
          const bundle = ingestMachineSyncReport(
            { db: ctx.db, box: ctx.secretBox, skillsDir: ctx.skillsDir },
            row,
            body,
          );
          return c.json(bundle);
        },
      );
    })

    .post('/api/machine/mcp-proxy/:slug', async (c) => {
      const token = bearer(c) ?? '';
      const machineRow = me(c);
      const rawBody = await c.req.arrayBuffer();
      if (!machineStillAuthorized(ctx, token, machineRow.id)) throw unauthorized();

      const slug = c.req.param('slug');
      const row = ctx.db
        .select()
        .from(mcpConnector)
        .where(and(eq(mcpConnector.teamId, machineRow.teamId), eq(mcpConnector.slug, slug)))
        .get();
      if (!row) throw notFound(`mcp connector ${slug}`);
      if (row.transport !== 'http' || row.url === null) {
        throw new HttpError(400, `mcp connector ${slug} is not an HTTP connector`);
      }

      const mcpDeps = {
        ...mcpConnectorDepsOf({
          db: ctx.db,
          box: ctx.secretBox,
          ...(ctx.mcpFetch !== undefined ? { mcpFetch: ctx.mcpFetch } : {}),
          mcpOAuthState: ctx.mcpOAuthState,
          ...(ctx.githubFetch !== undefined ? { githubFetch: ctx.githubFetch } : {}),
          ...(ctx.oauthClient !== undefined ? { oauthClient: ctx.oauthClient } : {}),
          ...(ctx.mcpDnsLookupFn !== undefined ? { dnsLookupFn: ctx.mcpDnsLookupFn } : {}),
        }),
        ...(ctx.mcpGithubApp !== undefined ? { githubApp: ctx.mcpGithubApp } : {}),
      };

      const initialEndpoint = await connectorEndpointBySlug(mcpDeps, machineRow.teamId, slug);
      if (initialEndpoint === null) {
        throw new HttpError(409, `mcp connector ${slug} is not deliverable`);
      }

      const clientAccept = c.req.header('accept');
      const clientSessionId = c.req.header('mcp-session-id');
      const clientContentType = c.req.header('content-type') ?? 'application/json';
      const upstreamFetch = brokerConnectorFetch(mcpDeps);

      const forwardOnce = async (
        endpoint: NonNullable<typeof initialEndpoint>,
      ): Promise<Response> => {
        const headers = new Headers();
        headers.set('content-type', clientContentType);
        if (clientAccept !== undefined && clientAccept !== '') {
          headers.set('accept', clientAccept);
        }
        if (clientSessionId !== undefined && clientSessionId !== '') {
          headers.set('mcp-session-id', clientSessionId);
        }
        const staticHeaders = openConnectorHeaders(mcpDeps, row);
        for (const [k, v] of Object.entries(staticHeaders)) {
          headers.set(k, v);
        }
        for (const [k, v] of Object.entries(endpoint.headers ?? {})) {
          headers.set(k, v);
        }
        try {
          return await upstreamFetch(endpoint.url, {
            method: 'POST',
            headers,
            body: rawBody,
          });
        } catch (err) {
          if (err instanceof HttpError) throw err;
          throw new HttpError(
            502,
            `upstream MCP request failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };

      const usedGeneration = row.tokenGeneration;
      let upstreamRes = await forwardOnce(initialEndpoint);
      if (upstreamRes.status === 401 && row.authKind === 'oauth') {
        await refreshMcpConnectorToken(mcpDeps, machineRow.teamId, row.id, {
          expectedGeneration: usedGeneration,
        });
        const freshEndpoint = await connectorEndpointBySlug(mcpDeps, machineRow.teamId, slug);
        if (freshEndpoint !== null) {
          await upstreamRes.body?.cancel().catch(() => {});
          upstreamRes = await forwardOnce(freshEndpoint);
        }
      }

      const resHeaders = new Headers();
      for (const name of ['content-type', 'mcp-session-id', 'cache-control', 'www-authenticate']) {
        const value = upstreamRes.headers.get(name);
        if (value !== null) resHeaders.set(name, value);
      }
      const resContentType = upstreamRes.headers.get('content-type') ?? '';
      if (resContentType.toLowerCase().includes('text/event-stream')) {
        if (!resHeaders.has('cache-control')) {
          resHeaders.set('cache-control', 'no-cache, no-transform');
        }
        resHeaders.set('x-accel-buffering', 'no');
      }
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        headers: resHeaders,
      });
    })

    .post('/api/machine/outside-usage', async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineOutsideUsageBodySchema, decoded ?? {}, 'body');
          storeOutsideUsage(ctx.db, row.id, body.rows);
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/offline', async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        async (row, decoded) => {
          const body = parseWith(machineOfflineBodySchema, decoded ?? {}, 'body');
          const applied = ctx.machineHub.endConnection(row.id, body.connectionId);
          if (applied) markOffline(deps, row.id);
          return c.json({ applied });
        },
      );
    })

    .get('/api/machine/stream', (c) => {
      const row = me(c);
      const token = bearer(c) ?? '';
      return openSseStream(c, async (stream) => {
        let lastWrite: Promise<unknown> = Promise.resolve();
        const unsubscribe = ctx.machineHub.subscribeMachine(
          row.teamId,
          row.id,
          (ev) => {
            lastWrite = stream.writeSSE({ data: JSON.stringify(ev) }).catch(() => {});
          },
          () => {
            void lastWrite.then(() => release());
          },
          peerHostOf(requestPeerOf(c, ctx.trustedProxies)),
        );
        const connectionId = ctx.machineHub.connectionId(row.id) ?? '';
        markConnected(deps, row.id);
        lastWrite = stream
          .writeSSE({ data: JSON.stringify({ type: 'hello', connectionId }) })
          .catch(() => {});
        try {
          resumeAndPublishQueuedWorkers(ctx, row.teamId, row.id);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, machineId: row.id },
            'failed to resume parked OAR workers for newly connected runner',
          );
        }
        try {
          await resendUnconfirmedOarWorkerInputsForMachine(oarWorkerDispatchOf(ctx), row.id);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, machineId: row.id },
            'failed to resend unconfirmed OAR worker inputs on hello',
          );
        }
        try {
          await drainQueuedOarFollowupsForMachine(oarWorkerDispatchOf(ctx), row.id);
        } catch (error) {
          ctx.logger?.warn(
            { err: error, machineId: row.id },
            'failed to drain queued OAR follow-ups on hello',
          );
        }
        const pingTimer = setInterval(() => {
          if (!machineStillAuthorized(ctx, token, row.id)) {
            if (ctx.machineHub.endConnection(row.id, connectionId)) markOffline(deps, row.id);
            release();
            return;
          }
          void stream.write(': ping\n\n').catch(() => {});
        }, ctx.pingIntervalMs);
        let release: () => void = () => {};
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        stream.onAbort(() => {
          ctx.machineHub.dropConnection(row.id, connectionId, () => markOffline(deps, row.id));
          release();
        });
        await held;
        clearInterval(pingTimer);
        unsubscribe();
      });
    })

    .post('/api/machine/workspace-file/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineWorkspaceFileReplySchema, decoded, 'body');
          if (!acceptWorkspaceFile(ctx.machineHub, row.id, requestId, body)) {
            throw new HttpError(404, 'Workspace file request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/workspace-test-merge/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineWorkspaceTestMergeReplySchema, decoded, 'body');
          if (!acceptWorkspaceTestMerge(ctx.machineHub, row.id, requestId, body)) {
            throw new HttpError(404, 'Workspace test merge request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/workspace-file-raw/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      const contentType = c.req.header('content-type') ?? '';
      if (contentType.includes('application/json')) {
        return executeMachineCommand(
          c,
          () => jsonBody(c),
          (row, decoded) => {
            const body = parseWith(machineWorkspaceFileRawErrorSchema, decoded, 'body');
            if (!acceptWorkspaceFileRawError(ctx.machineHub, row.id, requestId, body)) {
              throw new HttpError(404, 'Workspace file raw request not found');
            }
            return c.json({ ok: true as const });
          },
        );
      }
      const token = bearer(c) ?? '';
      const row = me(c);
      const connectionId = c.req.header('x-cairn-connection-id') ?? '';
      const totalSize = Number(c.req.header('x-cairn-total-size'));
      const start = Number(c.req.header('x-cairn-range-start'));
      const end = Number(c.req.header('x-cairn-range-end'));
      const partial = c.req.header('x-cairn-partial') === '1';
      if (
        !connectionId ||
        !Number.isSafeInteger(totalSize) ||
        totalSize < 0 ||
        !Number.isSafeInteger(start) ||
        start < 0 ||
        !Number.isSafeInteger(end) ||
        end < -1
      ) {
        throw new HttpError(400, 'Invalid workspace file raw stream headers');
      }
      if (totalSize > WORKSPACE_FILE_RAW_LIMIT) {
        throw new HttpError(413, 'Workspace file exceeds raw limit');
      }
      if (!machineStillAuthorized(ctx, token, row.id)) throw unauthorized();
      const accepted = acceptWorkspaceFileRawStream(
        ctx.machineHub,
        row.id,
        requestId,
        { connectionId, totalSize, start, end, partial },
        c.req.raw.body,
      );
      if (!accepted.accepted) {
        throw new HttpError(404, 'Workspace file raw request not found');
      }
      await accepted.done;
      return c.json({ ok: true as const });
    })

    .post('/api/machine/tool/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineToolResultBodySchema, decoded, 'body');
          if (!acceptMachineToolResult(ctx.machineHub, row.id, requestId, body)) {
            throw new HttpError(404, 'Machine tool request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    });

  const sub3 = new Hono()
    .post('/api/machine/accounts/change/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineAccountChangeReplySchema, decoded, 'body');
          if (!acceptRunnerAccountChange(ctx.machineHub, row.id, requestId, body)) {
            throw new HttpError(404, 'Account change request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/model-check/:requestId', async (c) => {
      const requestId = c.req.param('requestId');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineModelCheckReplySchema, decoded, 'body');
          if (!acceptRunnerReply(ctx.machineHub, row.id, 'model-check', requestId, body)) {
            throw new HttpError(404, 'Model check request not found');
          }
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/accounts/login/event', async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        async (row, decoded) => {
          const body = parseWith(machineAccountLoginEventBodySchema, decoded ?? {}, 'body');
          const accepted = receiveMachineAccountLoginEvent(
            { machineHub: ctx.machineHub, hub: ctx.hub },
            row.id,
            body,
          );
          if (!accepted) throw notFound('Account login session');
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/accounts/sync/event', async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        async (row, decoded) => {
          const body = parseWith(machineAccountSyncEventBodySchema, decoded ?? {}, 'body');
          if (!receiveMachineAccountSyncEvent(ctx, row.id, body)) throw notFound('Account sync');
          return c.json({ ok: true as const });
        },
      );
    })

    .get('/api/machine/computer/:callId/secrets', (c) => {
      const callId = parseWith(computerCallIdSchema, c.req.param('callId'), 'callId');
      const row = me(c);
      const payload = redeemBrowserSecretGrant({ db: deps.db, box: deps.box }, row.id, callId);
      c.header('cache-control', 'no-store');
      return c.json(payload);
    })

    .post('/api/machine/credential/bind', async (c) => {
      const token = bearer(c);
      if (!token) throw unauthorized();
      const body = parseWith(machineCredentialBindBodySchema, await jsonBody(c), 'body');
      if (!isDevicePublicKey(body.devicePublicKey)) throw new HttpError(400, 'invalid device key');
      const row = findMachineByBearer(ctx.db, ctx.secretBox, token);
      if (row === undefined || isMachineAccessToken(token)) throw unauthorized();
      const bound = ctx.db
        .update(machine)
        .set({ devicePublicKey: body.devicePublicKey })
        .where(and(eq(machine.id, row.id), isNull(machine.devicePublicKey)))
        .run();
      if (bound.changes !== 1) throw unauthorized();
      c.header('cache-control', 'no-store');
      return c.json({ ok: true as const });
    })

    .post('/api/machine/credential/challenge', async (c) => {
      const body = parseWith(machineCredentialChallengeBodySchema, await jsonBody(c), 'body');
      c.header('cache-control', 'no-store');
      return c.json({ challenge: newMachineChallenge(ctx.secretBox, body.machineId) });
    })

    .post('/api/machine/credential/token', async (c) => {
      const body = parseWith(machineCredentialTokenBodySchema, await jsonBody(c), 'body');
      const row = ctx.db.select().from(machine).where(eq(machine.id, body.machineId)).get();
      if (
        row === undefined ||
        row.retiredAt !== null ||
        row.tokenHash === null ||
        !redeemMachineChallenge(ctx.secretBox, row, body.challenge, body.signature)
      ) {
        throw unauthorized();
      }
      c.header('cache-control', 'no-store');
      return c.json(mintMachineAccessToken(ctx.secretBox, row));
    })

    .get('/api/machines/:id/workspaces/reclaimable', (c) => {
      const machineId = c.req.param('id');
      const token = bearer(c);
      const machineCaller = token ? findMachineByBearer(ctx.db, ctx.secretBox, token) : undefined;
      let teamId: string;
      if (machineCaller !== undefined) {
        if (machineCaller.id !== machineId) throw unauthorized();
        teamId = machineCaller.teamId;
      } else {
        if (ctx.authToken !== null && !isAuthenticatedCaller(c)) throw unauthorized();
        teamId = ctx.team.id;
      }
      const rawIds = c.req.query('ids') ?? c.req.query('conversationIds');
      const conversationIds =
        rawIds === undefined || rawIds.trim() === ''
          ? undefined
          : rawIds
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s !== '');
      const store = oarStreamStoreOf(ctx);
      const hasRequiredGitReceipt = (sessionId: string, runEpoch: number): boolean => {
        const metadata = store.readSessionMetadata(sessionId);
        if (metadata?.workspace === undefined) return true;
        try {
          const receipt = gitReceiptOfEpoch(store.readAll(sessionId), runEpoch);
          return receipt !== null && gitReceiptDelivered(receipt);
        } catch {
          return false;
        }
      };
      const rawProjectIds = c.req.query('projectIds');
      const projectIds =
        rawProjectIds === undefined || rawProjectIds.trim() === ''
          ? undefined
          : rawProjectIds
              .split(',')
              .map((s) => s.trim())
              .filter((s) => s !== '');
      const reclaimable = listReclaimableMachineWorkspaces(ctx.db, {
        machineId,
        teamId,
        ...(conversationIds !== undefined ? { conversationIds } : {}),
        hasRequiredGitReceipt,
      });
      const archivedProjectIds =
        projectIds === undefined
          ? []
          : listReclaimableArchivedProjects(ctx.db, { teamId, projectIds });
      return c.json(
        machineWorkspaceReclaimResponseSchema.parse({
          conversationIds: reclaimable,
          ...(archivedProjectIds.length > 0 ? { archivedProjectIds } : {}),
        }),
      );
    });
  return new Hono().route('/', machineSub).route('/', sub1).route('/', sub2).route('/', sub3);
}
