import {
  isServerVersionNewer,
  MACHINE_API_ROUTES,
  parseReportedCapabilities,
  parseStoredCapabilities,
  runnerNeedsUpdate,
  runnerNeedsVersionUpdate,
  SSE_EVENT_TYPES,
} from '@cairn/shared';
import { and, eq, isNull, or } from 'drizzle-orm';
import type { Context, Hono } from 'hono';
import { type machine as machineTable, session } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { forwardedOrigin } from '../lib/forwarded-origin.js';
import { forwardedHostFor, isTrustedProxyPeer } from '../lib/request-origin.js';
import { findMachineByBearer } from '../machines/machine-credential.js';
import { publishLinkedTodo } from '../machines/runner-offline.js';
import { readRunnerPackages } from '../machines/runner-packages.js';
import { resumeMemoryDeferredTodosForMachine } from '../runtime/oar/memory-deferred-resume.js';
import { resumeParkedOarWorkersForMachine } from '../runtime/oar/oar-worker-dispatch.js';
import type { AppContext } from '../system/context.js';
import { readServerVersionInfo } from '../system/server-version.js';
import { githubAppOf } from './helpers.js';
import { oarWorkerDispatchOf } from './oar-streams.js';

export function resumeAndPublishQueuedWorkers(
  ctx: AppContext,
  teamId: string,
  machineId: string,
): void {
  const queuedIds = ctx.db
    .select({ id: session.id })
    .from(session)
    .where(
      and(
        eq(session.teamId, teamId),
        eq(session.kind, 'worker'),
        eq(session.status, 'parked_offline'),
        or(isNull(session.machineId), eq(session.machineId, machineId)),
      ),
    )
    .all()
    .map((entry) => entry.id);
  const resumed = resumeParkedOarWorkersForMachine(oarWorkerDispatchOf(ctx), machineId);
  if (resumed > 0) {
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
    ctx.hub.publish(teamId, () => ({ type: SSE_EVENT_TYPES.sessionUpdated }));
  }
  void resumeMemoryDeferredTodosForMachine(ctx, teamId, machineId).catch((error) => {
    ctx.logger?.warn(
      { err: error, machineId },
      'failed to resume memory-deferred todos for runner',
    );
  });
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

export function presenceUpdateFor(
  ctx: AppContext,
  row: typeof machineTable.$inferSelect,
  reportedCapabilities: unknown,
):
  | { targetVersion: string; required?: boolean; updatePolicy?: 'drain' | 'background' }
  | undefined {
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
  return {
    targetVersion,
    ...(runnerNeedsUpdate(effectiveCaps) ? { required: true } : {}),
  };
}

export type MachineRow = typeof machineTable.$inferSelect;

declare module 'hono' {
  interface ContextVariableMap {
    authenticatedMachineId: string;
  }
}

export function bearer(c: Context): string | null {
  const header = c.req.header('authorization');
  if (!header) return null;
  const [scheme, value] = header.split(' ');
  if (scheme?.toLowerCase() !== 'bearer' || !value) return null;
  return value;
}

export function unauthorized(): HttpError {
  return new HttpError(401, 'unauthorized');
}

export function originOf(c: Context, trustedProxies?: ReadonlySet<string>): string {
  return forwardedOrigin({
    url: c.req.url,
    trustedProxy: isTrustedProxyPeer(c, trustedProxies),
    proto: c.req.header('x-forwarded-proto'),
    host: forwardedHostFor(c.req.header('host'), c.req.header('x-forwarded-host')),
  });
}

export function machineStillAuthorized(
  ctx: Pick<AppContext, 'db' | 'secretBox'>,
  token: string,
  machineId: string,
): boolean {
  return (
    findMachineByBearer(ctx.db, ctx.secretBox, token, { allowExpired: true })?.id === machineId
  );
}

export function registerMachineAuth(app: Hono, ctx: Pick<AppContext, 'db' | 'secretBox'>): void {
  app.use(MACHINE_API_ROUTES.wildcard, async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (
      path.startsWith(MACHINE_API_ROUTES.enrollPrefix) ||
      path.startsWith(MACHINE_API_ROUTES.credentialPrefix)
    ) {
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

export function createMachineRouteHelpers(ctx: AppContext) {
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

  return { deps, me, executeMachineCommand };
}
export type MachineRouteHelpers = ReturnType<typeof createMachineRouteHelpers>;
