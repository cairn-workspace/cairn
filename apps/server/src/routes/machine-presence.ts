import { networkInterfaces } from 'node:os';
import {
  MACHINE_API_ROUTES,
  machineEnrollBodySchema,
  machineEnrollConfirmBodySchema,
  machineEnrollPollBodySchema,
  machineEnrollStartBodySchema,
  machineOfflineBodySchema,
  machineOutsideUsageBodySchema,
  machinePresenceBodySchema,
  machineSyncPayloadSchema,
  machineWorktreesReportBodySchema,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { reconcileAccountSyncsForRunner } from '../accounts/providers/account-sync.js';
import { storeOutsideUsage } from '../accounts/providers/outside-usage.js';
import {
  reconcileTeamLiveRunnerQuotaStates,
  sweepQuotaWaitSteps,
} from '../accounts/providers/quota-wait.js';
import { machine, mcpConnector } from '../db/schema.js';
import {
  brokerConnectorFetch,
  connectorEndpointBySlug,
  mcpConnectorDepsOf,
  openConnectorHeaders,
  refreshMcpConnectorToken,
} from '../integrations/mcp-servers.js';
import { computeSyncRevision, ingestMachineSyncReport } from '../integrations/skills-sync.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import {
  buildRemoteRoutes,
  buildRunnerFallbackUrls,
  pickPreferredPairingOrigin,
  readTailscaleServeStatus,
} from '../lib/remote-routes.js';
import { isDirectLoopbackPeer, requestPeerOf } from '../lib/request-origin.js';
import { isAuthenticatedCaller } from '../lib/token-auth.js';
import { getTeamDesiredHarnessVersions } from '../machines/desired-harness-versions.js';
import { provenDeviceKey } from '../machines/machine-credential.js';
import {
  confirmEnrollment,
  createEnrollment,
  lookupPendingEnrollment,
  pollEnrollment,
  publishEnrollmentsChanged,
  publishEnrollmentsChangedAtExpiry,
} from '../machines/machine-enrollment.js';
import { storeMachineWorktrees } from '../machines/machine-worktrees.js';
import {
  enrollMachine,
  findApiKeyByPlain,
  machineRunningCount,
  markOffline,
  markPresence,
  toMachineRecord,
} from '../machines/machines.js';
import { publishLinkedTodo } from '../machines/runner-offline.js';
import { sweepCoordinatorQuotaRetries } from '../runtime/coordinator/coordinator-quota-resume.js';
import {
  drainQueuedOarFollowupsForMachine,
  reconcileOarWorkerPresence,
  resendUnconfirmedOarWorkerInputsForMachine,
} from '../runtime/oar/oar-worker-dispatch.js';
import { syncOarWorkerTodoStatus } from '../runtime/oar/oar-worker-todo-sync.js';
import { activeTeamGithubRepos } from '../state/projects/git.js';
import type { AppContext } from '../system/context.js';
import { localeOfTeam } from '../system/user-locale.js';
import { jsonBody, zodJson } from './helpers.js';
import {
  bearer,
  type MachineRouteHelpers,
  machineStillAuthorized,
  originOf,
  presenceUpdateFor,
  resumeAndPublishQueuedWorkers,
  unauthorized,
} from './machine-auth.js';
import { oarStreamStoreOf, oarWorkerDispatchOf, oarWorkerTodoSyncDepsOf } from './oar-streams.js';

export function createMachinePresenceRoutes(ctx: AppContext, helpers: MachineRouteHelpers) {
  const { deps, me, executeMachineCommand } = helpers;
  const resolveRemoteRoutes = async () => {
    const r = ctx.remote;
    if (r === undefined) return null;
    const tailscaleServeJson = r.tailscaleServeStatus
      ? await r.tailscaleServeStatus().catch(() => null)
      : await readTailscaleServeStatus().catch(() => null);
    return buildRemoteRoutes(r.environmentId, {
      listenHost: r.listenHost,
      listenPort: r.listenPort,
      interfaces: (r.networkInterfaces ?? networkInterfaces)(),
      tailscaleServeJson,
    });
  };
  const computeFallbackServerUrls = async (serverUrl: string): Promise<string[]> => {
    const remoteRoutes = await resolveRemoteRoutes();
    if (remoteRoutes === null) return [];
    return buildRunnerFallbackUrls(serverUrl, remoteRoutes.routes);
  };

  const attachFallbackServerUrls = async <T extends { serverUrl: string }>(
    machineRecord: T,
  ): Promise<T & { fallbackServerUrls?: string[] }> => {
    const fallbackServerUrls = await computeFallbackServerUrls(machineRecord.serverUrl);
    return fallbackServerUrls.length > 0 ? { ...machineRecord, fallbackServerUrls } : machineRecord;
  };

  const sub1 = new Hono().post(MACHINE_API_ROUTES.enroll, async (c) => {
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
    return c.json(await attachFallbackServerUrls(result));
  });

  const ENROLL_START_RATE_CAP = 20;
  const ENROLL_START_RATE_WINDOW_MS = 600_000;
  const ENROLL_START_PEER_CAP = 1_000;
  const enrollStartRates = new Map<string, number[]>();

  const sub2 = new Hono()
    .post(MACHINE_API_ROUTES.enrollStart, async (c) => {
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
        url: `cairn://machines/authorize?enroll=${encodeURIComponent(created.enrollId)}`,
        code: `${created.code.slice(0, 4)}-${created.code.slice(4)}`,
        pollSecret: created.pollSecret,
      });
    })

    .post(MACHINE_API_ROUTES.enrollPoll, async (c) => {
      c.header('cache-control', 'no-store');
      const body = parseWith(machineEnrollPollBodySchema, await jsonBody(c), 'body');
      return c.json(pollEnrollment(ctx.enrollments, body));
    })

    .post(MACHINE_API_ROUTES.enrollConfirm, zodJson(machineEnrollConfirmBodySchema), async (c) => {
      c.header('cache-control', 'no-store');
      const body = c.req.valid('json');
      const callerOrigin = originOf(c, ctx.trustedProxies);
      const pending = lookupPendingEnrollment(ctx.enrollments, body);
      const remoteRoutes = await resolveRemoteRoutes();
      const serverUrl =
        pending?.fromLocalHost === false && remoteRoutes !== null
          ? (pickPreferredPairingOrigin(remoteRoutes.routes, callerOrigin) ?? callerOrigin)
          : callerOrigin;
      const fallbackServerUrls =
        remoteRoutes !== null ? buildRunnerFallbackUrls(serverUrl, remoteRoutes.routes) : [];
      const machine = confirmEnrollment(deps, ctx.enrollments, {
        ...('enrollId' in body ? { enrollId: body.enrollId } : { code: body.code }),
        teamId: ctx.team.id,
        serverUrl,
        ...(fallbackServerUrls.length > 0 ? { fallbackServerUrls } : {}),
        ownerApproved: ctx.authToken === null || isAuthenticatedCaller(c),
        retireToken: body.retireToken,
      });
      publishEnrollmentsChanged(ctx.hub, ctx.team.id);
      return c.json({ machine });
    })

    .get(MACHINE_API_ROUTES.me, (c) => {
      const row = me(c);
      return c.json(toMachineRecord(row, machineRunningCount(deps.db, row.id)));
    })

    .get(MACHINE_API_ROUTES.locale, (c) => {
      me(c);
      return c.json({ locale: localeOfTeam(ctx.db) });
    })

    .post(MACHINE_API_ROUTES.presence, async (c) => {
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
              type: SSE_EVENT_TYPES.machinePresence,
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
            ctx.hub.publish(row.teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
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

    .post(MACHINE_API_ROUTES.sync, async (c) => {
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

    .post(MACHINE_API_ROUTES.mcpProxy, async (c) => {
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

    .post(MACHINE_API_ROUTES.outsideUsage, async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          const body = parseWith(machineOutsideUsageBodySchema, decoded ?? {}, 'body');
          storeOutsideUsage(ctx.db, row.id, body.rows, body.reportedAt ?? 0);
          return c.json({ ok: true as const });
        },
      );
    })

    .post('/api/machine/:id/worktrees', async (c) => {
      const targetId = c.req.param('id');
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        (row, decoded) => {
          if (row.id !== targetId) throw unauthorized();
          const body = parseWith(machineWorktreesReportBodySchema, decoded ?? {}, 'body');
          storeMachineWorktrees(ctx.db, row.id, body.worktrees);
          return c.json({ ok: true as const });
        },
      );
    })

    .post(MACHINE_API_ROUTES.offline, async (c) => {
      return executeMachineCommand(
        c,
        () => jsonBody(c),
        async (row, decoded) => {
          const body = parseWith(machineOfflineBodySchema, decoded ?? {}, 'body');
          const applied = ctx.machineHub.endConnection(row.id, body.connectionId);
          if (applied) markOffline(deps, row.id, body.reason ?? 'closed');
          return c.json({ applied });
        },
      );
    });
  return new Hono().route('/', sub1).route('/', sub2);
}
