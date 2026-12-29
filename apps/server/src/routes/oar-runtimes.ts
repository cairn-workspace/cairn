import { MACHINE_API_ROUTES, redactText } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { z } from 'zod';
import { machine } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import type { AppContext } from '../system/context.js';
import { zodJson } from './helpers.js';

type SessionlessOperation =
  | 'installation'
  | 'installedSessionCapabilities'
  | 'listModels'
  | 'authStatus'
  | 'accountUsage'
  | 'checkUpdate';

interface SessionlessUnsupported {
  readonly kind: 'unsupported';
  readonly operation: SessionlessOperation;
  readonly reason: string;
  readonly code?: string;
}

interface SessionlessUnavailable {
  readonly kind: 'unavailable';
  readonly operation: SessionlessOperation;
  readonly reason: string;
  readonly code?: string;
}

type SessionlessResult<T> =
  { readonly kind: 'ok'; readonly value: T } | SessionlessUnsupported | SessionlessUnavailable;

interface AgySessionlessInventory {
  installation: SessionlessResult<unknown>;
  capabilities: SessionlessResult<unknown>;
  models: SessionlessResult<unknown>;
  auth: SessionlessResult<unknown>;
  quota: SessionlessResult<unknown>;
  update: SessionlessResult<unknown>;
}

interface AgySessionlessReport {
  readonly teamId: string;
  readonly machineId: string;
  readonly reportedAt: number;
  readonly inventory: AgySessionlessInventory;
}

declare module '../system/context.js' {
  interface AppContext {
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
