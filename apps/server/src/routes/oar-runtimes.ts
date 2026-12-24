import { MACHINE_API_ROUTES, redactText } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { machine } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { zodJson } from './helpers.js';

export type SessionlessOperation =
  | 'installation'
  | 'installedSessionCapabilities'
  | 'listModels'
  | 'authStatus'
  | 'accountUsage'
  | 'checkUpdate';

/** The host does not expose this AGY sessionless operation here. Never a guess. */
export interface SessionlessUnsupported {
  readonly kind: 'unsupported';
  readonly operation: SessionlessOperation;
  readonly reason: string;
  readonly code?: string;
}

/** The operation is exposed but could not complete. The reason is redacted for operators. */
export interface SessionlessUnavailable {
  readonly kind: 'unavailable';
  readonly operation: SessionlessOperation;
  readonly reason: string;
  readonly code?: string;
}

export type SessionlessResult<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | SessionlessUnsupported
  | SessionlessUnavailable;

/**
 * A live AGY sessionless inspector. The daemon owns the probes and already redacts
 * operator summaries; the route re-scrubs as defence in depth.
 */
export interface AgySessionlessInspector {
  installation(): Promise<SessionlessResult<unknown>>;
  installedSessionCapabilities(): Promise<SessionlessResult<unknown>>;
  listModels(): Promise<SessionlessResult<unknown>>;
  authStatus(): Promise<SessionlessResult<unknown>>;
  accountUsage(): Promise<SessionlessResult<unknown>>;
  checkUpdate(): Promise<SessionlessResult<unknown>>;
}

export interface AgySessionlessInventory {
  installation: SessionlessResult<unknown>;
  capabilities: SessionlessResult<unknown>;
  models: SessionlessResult<unknown>;
  auth: SessionlessResult<unknown>;
  quota: SessionlessResult<unknown>;
  update: SessionlessResult<unknown>;
}

/** The latest redacted snapshot a machine daemon reported for its team. */
export interface AgySessionlessReport {
  readonly teamId: string;
  readonly machineId: string;
  readonly reportedAt: number;
  readonly inventory: AgySessionlessInventory;
}

declare module '../context.js' {
  interface AppContext {
    agySessionless?: AgySessionlessInspector;
    agySessionlessReports?: Map<string, AgySessionlessReport>;
  }
}

const EMAIL_PATTERN = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const HOME_PATH_PATTERN =
  /(?<![A-Za-z0-9._-])(?:~[^\s"'`)]*|\/(?:Users|home|root)\/[^\s"'`)]*|[A-Za-z]:\\[^\s"'`)]*)/gu;

function scrubText(value: string): string {
  const withoutEmails = value.replace(EMAIL_PATTERN, '[REDACTED_EMAIL]');
  const withoutPaths = withoutEmails.replace(HOME_PATH_PATTERN, '[REDACTED_PATH]');
  return redactText(withoutPaths);
}

function redactDeep(value: unknown): unknown {
  if (typeof value === 'string') return scrubText(value);
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value !== null && typeof value === 'object') {
    const redacted: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      redacted[key] = redactDeep(entry);
    }
    return redacted;
  }
  return value;
}

function sessionlessResultSchemaFor(operation: SessionlessOperation) {
  return z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('ok'), value: z.json() }),
    z.strictObject({
      kind: z.literal('unsupported'),
      operation: z.literal(operation),
      reason: z.string(),
      code: z.string().optional(),
    }),
    z.strictObject({
      kind: z.literal('unavailable'),
      operation: z.literal(operation),
      reason: z.string(),
      code: z.string().optional(),
    }),
  ]);
}

/** The six facets a daemon may report; any other key is rejected, not stored. */
const inventoryReportSchema = z.strictObject({
  installation: sessionlessResultSchemaFor('installation'),
  capabilities: sessionlessResultSchemaFor('installedSessionCapabilities'),
  models: sessionlessResultSchemaFor('listModels'),
  auth: sessionlessResultSchemaFor('authStatus'),
  quota: sessionlessResultSchemaFor('accountUsage'),
  update: sessionlessResultSchemaFor('checkUpdate'),
});

function reportStoreOf(ctx: AppContext): Map<string, AgySessionlessReport> {
  ctx.agySessionlessReports ??= new Map();
  return ctx.agySessionlessReports;
}

function latestReportForTeam(
  reports: Map<string, AgySessionlessReport>,
  teamId: string,
): AgySessionlessReport | undefined {
  let latest: AgySessionlessReport | undefined;
  for (const report of reports.values()) {
    if (report.teamId !== teamId) continue;
    // Later entries win ties so a fresh report always replaces an older one.
    if (latest === undefined || report.reportedAt >= latest.reportedAt) latest = report;
  }
  return latest;
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message.trim() !== '' ? error.message : String(error);
}

function unsupported(operation: SessionlessOperation): SessionlessUnsupported {
  return {
    kind: 'unsupported',
    operation,
    code: 'capability_unavailable',
    reason: 'no live AGY sessionless inspector is configured on this server',
  };
}

function unavailable(
  operation: SessionlessOperation,
  reason: string,
  code = 'operation_failed',
): SessionlessUnavailable {
  return { kind: 'unavailable', operation, reason: scrubText(reason), code };
}

async function facet(
  operation: SessionlessOperation,
  call: () => Promise<SessionlessResult<unknown>>,
): Promise<SessionlessResult<unknown>> {
  try {
    return await call();
  } catch (error) {
    return unavailable(operation, `AGY sessionless probe failed: ${messageOf(error)}`);
  }
}

function withoutInspector(): AgySessionlessInventory {
  return {
    installation: unsupported('installation'),
    capabilities: unsupported('installedSessionCapabilities'),
    models: unsupported('listModels'),
    auth: unsupported('authStatus'),
    quota: unsupported('accountUsage'),
    update: unsupported('checkUpdate'),
  };
}

/** Read every redacted AGY facet, or report each one unsupported when no inspector is wired. */
export async function readAgySessionlessInventory(
  inspector: AgySessionlessInspector | undefined,
): Promise<AgySessionlessInventory> {
  if (inspector === undefined) return withoutInspector();
  const [installation, capabilities, models, auth, quota, update] = await Promise.all([
    facet('installation', () => inspector.installation()),
    facet('installedSessionCapabilities', () => inspector.installedSessionCapabilities()),
    facet('listModels', () => inspector.listModels()),
    facet('authStatus', () => inspector.authStatus()),
    facet('accountUsage', () => inspector.accountUsage()),
    facet('checkUpdate', () => inspector.checkUpdate()),
  ]);
  return redactDeep({
    installation,
    capabilities,
    models,
    auth,
    quota,
    update,
  }) as AgySessionlessInventory;
}

export function createOarRuntimeRoutes(ctx: AppContext) {
  const noStore = (c: Context): void => {
    c.header('cache-control', 'no-store');
  };

  return new Hono().get('/api/oar/runtimes/antigravity', async (c) => {
    noStore(c);
    if (ctx.agySessionless !== undefined) {
      return c.json(await readAgySessionlessInventory(ctx.agySessionless));
    }
    const report = latestReportForTeam(reportStoreOf(ctx), ctx.team.id);
    return c.json(report?.inventory ?? withoutInspector());
  });
}

/** Store a daemon's redacted AGY snapshot for the owner's team to read later. */
export function registerMachineOarRuntimeRoutes(app: Hono, ctx: AppContext): void {
  app.post(MACHINE_API_ROUTES.oarRuntimesAntigravity, zodJson(inventoryReportSchema), (c) => {
    const machineId = c.get('authenticatedMachineId');
    const row = ctx.db.select().from(machine).where(eq(machine.id, machineId)).get();
    if (row === undefined) throw new HttpError(401, 'unauthorized');
    const body = c.req.valid('json');
    const inventory = redactDeep(body) as AgySessionlessInventory;
    reportStoreOf(ctx).set(machineId, {
      teamId: row.teamId,
      machineId,
      reportedAt: Date.now(),
      inventory,
    });
    c.header('cache-control', 'no-store');
    return c.json({ ok: true as const });
  });
}
