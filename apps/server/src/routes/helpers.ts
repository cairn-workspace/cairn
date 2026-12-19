import {
  BRAND,
  type MemoryRecord,
  nonBlankText,
  phaseSchema,
  routeOverrideInputSchema,
  SECRET_NAME_PATTERN,
  SECRET_NAME_RULE,
  secretDeliverySchema,
  secretHttpPolicySchema,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { validator } from 'hono/validator';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { type agentMemory, project, team } from '../db/schema.js';
import { sha256Hex } from '../lib/crypto.js';
import { HttpError, notFound, parseWith } from '../lib/errors.js';
import { assertDeviceActive } from '../services/machines/paired-devices.js';
import { oarWorkerDispatchOf } from '../services/oar/oar-worker-dispatch-context.js';
import { isPersonalSpace } from '../services/projects/project-scope.js';
import { type ResolvedGitAuth, resolveGitAuth } from '../services/providers/credentials.js';

export const SESSION_COOKIE = BRAND.sessionCookieName;

export const GIT_AUTH_REALM = 'cairn-git';

export const SINGLETON_INSTANCE_ALIASES = new Set(['default', 'self', 'local', 'singleton']);

export function resolveInstanceId(ctx: AppContext, requestedId?: string): string {
  if (requestedId === undefined || requestedId === ctx.team.id) {
    return ctx.team.id;
  }
  if (SINGLETON_INSTANCE_ALIASES.has(requestedId)) {
    if (requestedId === 'singleton') {
      const teamCount = ctx.db.select({ id: team.id }).from(team).limit(2).all().length;
      if (teamCount > 1) {
        throw notFound(`team ${requestedId}`);
      }
    }
    return ctx.team.id;
  }
  throw notFound(`team ${requestedId}`);
}

export function requireTeam(ctx: AppContext, id: string): string {
  return resolveInstanceId(ctx, id);
}

export function requireProject(ctx: AppContext, id: string): typeof project.$inferSelect {
  const row = ctx.db.select().from(project).where(eq(project.id, id)).get();
  if (!row || isPersonalSpace(row)) throw notFound(`project ${id}`);
  return row;
}

export const patchTodoBodySchema = z.object({
  title: nonBlankText.optional(),
  spec: z.string().optional(),
  phase: phaseSchema.optional(),
  orderIndex: z.number().optional(),
  projectId: nonBlankText.optional(),
  blockedBy: z.array(nonBlankText).optional(),
  assignment: z.unknown().optional(),
  routeOverride: routeOverrideInputSchema.nullable().optional(),
});

export const patchSecretBodySchema = z.object({
  name: z.string().regex(SECRET_NAME_PATTERN, SECRET_NAME_RULE).optional(),
  kind: z.enum(['secret']).optional(),
  description: z.string().nullish(),
  value: z.string().optional(),
  delivery: secretDeliverySchema.optional(),
  http: secretHttpPolicySchema.optional(),
});

export function toMemoryRecord(row: typeof agentMemory.$inferSelect): MemoryRecord {
  return {
    id: row.id,
    agentId: row.agentId,
    teamId: row.teamId,
    title: row.title,
    content: row.content,
    projectId: row.projectId,
    sourceTodoId: row.sourceTodoId,
    sourceBuildId: row.sourceBuildId,
    source: row.source,
    layer: row.layer,
    threadId: row.threadId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    invalidAt: row.invalidAt,
    supersededBy: row.supersededBy,
    lastInjectedAt: row.lastInjectedAt,
    history: row.history,
  };
}

export async function jsonBody(c: Context): Promise<unknown> {
  const body = await c.req.json().catch(() => null);
  assertDeviceActive(c);
  return body;
}

export function zodJson<T extends z.ZodType>(schema: T) {
  return validator('json', (value: z.input<T>, c): z.output<T> => {
    assertDeviceActive(c);
    return parseWith(schema, value, 'body');
  });
}

export function zodQuery<T extends z.ZodType>(schema: T) {
  return validator('query', (value): z.output<T> => parseWith(schema, value, 'query'));
}

export const integerQuery = (bounds: { min: number; max: number }) =>
  z
    .string()
    .trim()
    .regex(/^-?\d+$/, 'must be an integer')
    .refine((raw) => Number(raw) >= bounds.min && Number(raw) <= bounds.max, {
      message: `must be between ${bounds.min} and ${bounds.max}`,
    })
    .optional();

export const optionalNumber = (raw: string | undefined): number | undefined =>
  raw === undefined ? undefined : Number(raw);

export async function optionalJsonBody(c: Context): Promise<unknown> {
  const raw = await c.req.text();
  if (raw.trim() === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid JSON body');
  }
}

export async function formDataBody(c: Context): Promise<FormData> {
  const type = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  if (type !== 'multipart/form-data' && type !== 'application/x-www-form-urlencoded') {
    throw new HttpError(400, 'expected a multipart/form-data body');
  }
  try {
    return await c.req.formData();
  } catch {
    throw new HttpError(400, 'invalid multipart/form-data body');
  }
}

export function requestOrigin(c: Context): string {
  return new URL(c.req.url).origin;
}

export function verifyGitBasicAuth(ctx: AppContext, header: string): ResolvedGitAuth | null {
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match) return null;
  const decoded = Buffer.from(match[1] ?? '', 'base64').toString('utf8');
  const sep = decoded.indexOf(':');
  if (sep < 0) return null;
  const secret = decoded.slice(sep + 1);
  if (secret === '') return null;
  const hash = Buffer.from(sha256Hex(secret));
  return resolveGitAuth(ctx.db, hash);
}

export function githubAppOf(ctx: AppContext) {
  return {
    githubAppTokenSocket: ctx.githubAppTokenSocket ?? null,
    githubAppIdentity: ctx.githubAppIdentity ?? null,
  };
}

export function svcOf(ctx: AppContext) {
  return {
    ...githubAppOf(ctx),
    db: ctx.db,
    hub: ctx.hub,
    machineHub: ctx.machineHub,
    user: ctx.user,
    vapidKeys: ctx.vapidKeys,
    convHub: ctx.convHub,
    homeDir: ctx.homeDir,
    dataDir: ctx.dataDir,
    reposDir: ctx.reposDir,
    attachmentsDir: ctx.attachmentsDir,
    skillsDir: ctx.skillsDir,
    mcpConfigPath: ctx.mcpConfigPath,
    box: ctx.secretBox,
    oauthClient: ctx.oauthClient,
    oarWorkers: () => oarWorkerDispatchOf(ctx),
    isCoordinatorThreadActive: (threadId: string) =>
      ctx.oarCoordinatorSupervisor === undefined
        ? undefined
        : ctx.oarCoordinatorSupervisor.hasActiveTurn(threadId),
    ...(ctx.githubFetch !== undefined ? { githubFetch: ctx.githubFetch } : {}),
  };
}
