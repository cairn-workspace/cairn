import { createHash } from 'node:crypto';
import {
  type ActionEntry,
  AGENT_MAIL_APPROVAL_NOTE,
  CONNECTOR_TOOL_NAME_MAX,
  cachedConnectorToolsSchema,
  connectorActionEntry,
  connectorToolName,
  type McpConnectorTool,
  parseConnectorToolName,
  type RemoteToolDef,
  redactSecrets,
  registerSecretValues,
  type SecretBox,
  sanitizeToolParameters,
  type UserRecord,
} from '@cairn/shared';
import {
  type OutputUnit,
  type Schema,
  type ValidationResult,
  Validator,
} from '@cfworker/json-schema';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { actionJournal, mcpConnector } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { proposalCardId } from '../actions/action-proposals.js';
import { executeAction } from '../actions/action-registry.js';
import { announceQuestion } from '../coordinator/coordinator-questions.js';
import type { VapidKeys } from '../notifications/push.js';
import type { ConversationStreamHub, TeamStreamHub } from '../system/events.js';
import { localeOfTeam } from '../system/user-locale.js';
import {
  assertBrokerUrlSafe,
  type BrokerUrlSafetyOptions,
  createBrokerFetch,
  type DnsLookupFn,
  OFFICIAL_SAAS_MCP_HOSTS,
} from './connector-url-safety.js';
import {
  CONNECTOR_TOOL_HYDRATE_BOUND_MS,
  callConnectorTool,
  connectorEndpointBySlug,
  hydrateMissingConnectorTools,
  type McpConnectorDeps,
} from './mcp-servers.js';
import { openGrantedSecretValue } from './secrets.js';

export {
  assertBrokerUrlSafe,
  type BrokerUrlSafetyOptions,
  type DnsLookupFn,
  OFFICIAL_SAAS_MCP_HOSTS,
};

export interface ConnectorBrokerDeps {
  db: Db;
  assertClaim?: () => void;
  mcp: McpConnectorDeps;
  hub?: TeamStreamHub;
  convHub?: ConversationStreamHub;
  user?: UserRecord;
  vapidKeys?: VapidKeys | null;
  reposDir: string;
}

export interface ConnectorCallContext {
  teamId: string;
  threadId: string;
  scopeProjectId: string | null;
  untrustedTurn?: boolean;
  mcpGrant: readonly string[] | null;
  assertTurnClaim?: () => void;
}

type ConnectorRow = typeof mcpConnector.$inferSelect;

function cachedTools(row: ConnectorRow): McpConnectorTool[] {
  const parsed = cachedConnectorToolsSchema.safeParse(row.toolsJson ?? []);
  return parsed.success ? parsed.data : [];
}

function inputHash(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

export interface ConnectorToolDescriptor {
  name: string;
  description: string;
  inputSchema: Readonly<Record<string, unknown>>;
  annotations?: Record<string, unknown>;
}

interface CachedConnectorDescriptors {
  readonly fingerprint: string;
  readonly descriptors: readonly ConnectorToolDescriptor[];
}

const connectorToolDefsCache = new WeakMap<Db, Map<string, CachedConnectorDescriptors>>();

export function clearConnectorToolDefsCache(db?: Db): void {
  if (db !== undefined) {
    connectorToolDefsCache.delete(db);
  }
}

function connectorRowsFingerprint(rows: readonly ConnectorRow[]): string {
  const hash = createHash('sha256');
  for (const row of rows) {
    hash.update(
      `${row.id}\0${row.slug}\0${row.label}\0${row.status}\0${row.updatedAt}\0${JSON.stringify(row.toolsJson ?? null)}\n`,
    );
  }
  return hash.digest('hex');
}

export function connectorToolDescriptorsForTeam(db: Db, teamId: string): ConnectorToolDescriptor[] {
  const rows = db
    .select()
    .from(mcpConnector)
    .where(
      and(
        eq(mcpConnector.teamId, teamId),
        eq(mcpConnector.transport, 'http'),
        inArray(mcpConnector.status, ['connected', 'error']),
      ),
    )
    .orderBy(asc(mcpConnector.slug))
    .all();
  const fingerprint = connectorRowsFingerprint(rows);
  let teamCache = connectorToolDefsCache.get(db);
  const cached = teamCache?.get(teamId);
  if (cached !== undefined && cached.fingerprint === fingerprint) {
    return cached.descriptors.map((def) => ({ ...def }));
  }
  const defs: ConnectorToolDescriptor[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const tools = cachedTools(row);
    if (row.status === 'error' && tools.length === 0) continue;
    for (const tool of tools) {
      const name = connectorToolName(row.slug, tool.name);
      if (name.length > CONNECTOR_TOOL_NAME_MAX || seen.has(name)) continue;
      seen.add(name);
      const parameters = sanitizeToolParameters(tool.inputSchema);
      const inputSchema = (
        parameters !== undefined && typeof parameters === 'object' && !Array.isArray(parameters)
          ? (parameters as Record<string, unknown>)
          : { type: 'object', properties: {} }
      ) as Readonly<Record<string, unknown>>;
      defs.push({
        name,
        description: tool.description ?? `${row.label} tool ${tool.name}`,
        inputSchema,
        ...(tool.annotations !== undefined
          ? { annotations: tool.annotations as Record<string, unknown> }
          : {}),
      });
    }
  }
  if (teamCache === undefined) {
    teamCache = new Map();
    connectorToolDefsCache.set(db, teamCache);
  }
  teamCache.set(teamId, { fingerprint, descriptors: defs });
  return defs.map((def) => ({ ...def }));
}

export function connectorToolDefsForTeam(
  db: Db,
  teamId: string,
  options?: { readonly readOnlyOnly?: boolean },
): RemoteToolDef[] {
  const descriptors = connectorToolDescriptorsForTeam(db, teamId);
  const filtered =
    options?.readOnlyOnly === true
      ? descriptors.filter((def) => def.annotations?.readOnlyHint === true)
      : descriptors;
  return filtered.map((def) => ({
    name: def.name,
    description: def.description,
    ...(def.inputSchema === undefined ? {} : { parameters: def.inputSchema }),
  }));
}

function journalRow(
  deps: ConnectorBrokerDeps,
  ctx: ConnectorCallContext,
  actionId: string,
  targetId: string,
  input: unknown,
  kind: 'run' | 'error',
): void {
  deps.db
    .insert(actionJournal)
    .values({
      id: newRecordId(),
      teamId: ctx.teamId,
      actionId,
      targetId,
      actor: 'coordinator',
      surface: 'coordinator',
      kind,
      inputHash: inputHash(input),
      createdAt: nowMs(),
    })
    .run();
}

function mappedValidationError(unit: OutputUnit): string | null {
  if (unit.keyword === 'required') {
    const property = /"([^"]+)"/.exec(unit.error)?.[1];
    return property === undefined ? null : `missing ${property}`;
  }
  if (unit.keyword === 'type') {
    const expected = /Expected "([^"]+)"/.exec(unit.error)?.[1];
    return expected === undefined ? null : `expected ${expected}`;
  }
  if (unit.keyword === 'additionalProperties') {
    const property = /Property "([^"]+)"/.exec(unit.error)?.[1];
    return property === undefined ? null : `unexpected ${property}`;
  }
  return null;
}

function validateConnectorArgs(schema: unknown, params: unknown): string | null {
  if (schema === undefined || schema === null) schema = { type: 'object' };
  if (typeof schema !== 'boolean' && (typeof schema !== 'object' || Array.isArray(schema))) {
    return 'tool schema must be a JSON Schema object or boolean';
  }
  let result: ValidationResult;
  try {
    result = new Validator(schema as Schema, '2020-12', true).validate(params);
  } catch {
    return 'tool schema is not a valid JSON Schema';
  }
  if (result.valid) return null;
  for (const unit of result.errors) {
    const message = mappedValidationError(unit);
    if (message !== null) return message;
  }
  return result.errors[0]?.error ?? 'invalid arguments';
}

function gateOutboundAction(
  deps: Pick<ConnectorBrokerDeps, 'db' | 'reposDir' | 'hub' | 'convHub' | 'user' | 'vapidKeys'>,
  ctx: ConnectorCallContext,
  entry: ActionEntry,
  params: Record<string, unknown>,
): string | null {
  const result = executeAction(
    {
      db: deps.db,
      reposDir: deps.reposDir,
      ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
      locale: deps.user?.locale ?? localeOfTeam(deps.db),
    },
    {
      id: entry.id,
      input: params,
      actor: 'coordinator',
      surface: 'coordinator',
      teamId: ctx.teamId,
      threadId: ctx.threadId,
      scopeProjectId: ctx.scopeProjectId,
      ...(ctx.untrustedTurn === true ? { untrustedTurn: true } : {}),
      registry: [entry],
    },
  );
  if (result.status !== 'pending') return null;
  if (result.created)
    announceQuestion(
      {
        db: deps.db,
        ...(deps.hub !== undefined ? { hub: deps.hub } : {}),
        ...(deps.convHub !== undefined ? { convHub: deps.convHub } : {}),
        ...(deps.user !== undefined ? { user: deps.user } : {}),
        vapidKeys: deps.vapidKeys,
      },
      ctx.threadId,
      proposalCardId(result.proposalId),
    );
  return JSON.stringify({
    ...result,
    note: AGENT_MAIL_APPROVAL_NOTE,
  });
}

function extractEndpointSecrets(headers?: Readonly<Record<string, string>>): string[] {
  if (!headers) return [];
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (!SENSITIVE_HEADER_NAMES.has(k.toLowerCase()) || v.trim() === '') continue;
    secrets.push(v);
    const bare = v.replace(/^bearer\s+/i, '').trim();
    if (bare.length > 0 && bare !== v) secrets.push(bare);
  }
  if (secrets.length > 0) registerSecretValues(secrets);
  return secrets;
}

async function invokeBrokeredConnectorTool(
  deps: ConnectorBrokerDeps,
  endpoint: Awaited<ReturnType<typeof connectorEndpointBySlug>>,
  toolName: string,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
  replay?: { teamId: string; slug: string },
): Promise<string> {
  if (endpoint === null) throw new HttpError(409, 'connector is not deliverable');
  const secrets = extractEndpointSecrets(endpoint.headers);
  try {
    const output = await callConnectorTool(deps.mcp, endpoint, toolName, params, signal, replay);
    return sanitizeBrokerText(output, secrets);
  } catch (err) {
    if (err instanceof HttpError) {
      throw new HttpError(err.status, sanitizeBrokerText(err.message, secrets));
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(sanitizeBrokerText(rawMsg, secrets));
  }
}

export async function executeConnectorToolCall(
  deps: ConnectorBrokerDeps,
  ctx: ConnectorCallContext,
  name: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const parsed = parseConnectorToolName(name);
  if (parsed === null) throw new HttpError(400, `unknown connector tool ${name}`);
  const actionId = `connector.${parsed.slug}.${parsed.tool}`;
  if (!(ctx.mcpGrant ?? []).includes(parsed.slug)) {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(403, `connector ${parsed.slug} is outside the step's grant`);
  }
  let row = deps.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, ctx.teamId), eq(mcpConnector.slug, parsed.slug)))
    .get();
  if (row === undefined) {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(400, `unknown connector ${parsed.slug}`);
  }
  if (row.status !== 'connected') {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(409, `connector ${parsed.slug} is ${row.status}`);
  }
  if (row.toolsJson === null && row.transport === 'http' && row.url !== null) {
    await hydrateMissingConnectorTools(deps.mcp, {
      teamId: ctx.teamId,
      connectorId: row.id,
      boundMs: CONNECTOR_TOOL_HYDRATE_BOUND_MS,
    });
    ctx.assertTurnClaim?.();
    row = deps.db
      .select()
      .from(mcpConnector)
      .where(and(eq(mcpConnector.teamId, ctx.teamId), eq(mcpConnector.slug, parsed.slug)))
      .get();
    if (row === undefined) {
      journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
      throw new HttpError(400, `unknown connector ${parsed.slug}`);
    }
    if (row.status !== 'connected') {
      journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
      throw new HttpError(409, `connector ${parsed.slug} is ${row.status}`);
    }
  }
  const tool = cachedTools(row).find((item) => item.name === parsed.tool);
  if (tool === undefined) {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(400, `connector ${parsed.slug} has no tool ${parsed.tool}`);
  }
  const failure = validateConnectorArgs(tool.inputSchema, params);
  if (failure !== null) {
    journalRow(deps, ctx, actionId, parsed.slug, params, 'error');
    throw new HttpError(400, `invalid args for ${parsed.tool}: ${failure}`);
  }
  const entry = connectorActionEntry(parsed.slug, tool.name, tool.annotations);
  if (entry.class === 'free') {
    const endpoint = await connectorEndpointBySlug(deps.mcp, ctx.teamId, parsed.slug);
    ctx.assertTurnClaim?.();
    if (endpoint === null) {
      journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
      throw new HttpError(409, `connector ${parsed.slug} is not deliverable`);
    }
    journalRow(deps, ctx, entry.id, parsed.slug, params, 'run');
    try {
      return await invokeBrokeredConnectorTool(deps, endpoint, tool.name, params, signal, {
        teamId: ctx.teamId,
        slug: parsed.slug,
      });
    } catch (err) {
      journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
      throw err;
    }
  }
  const parked = gateOutboundAction(deps, ctx, entry, params);
  if (parked !== null) return parked;
  const endpoint = await connectorEndpointBySlug(deps.mcp, ctx.teamId, parsed.slug);
  ctx.assertTurnClaim?.();
  if (endpoint === null) {
    journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
    throw new HttpError(409, `connector ${parsed.slug} is not deliverable`);
  }
  try {
    return await invokeBrokeredConnectorTool(deps, endpoint, tool.name, params, signal);
  } catch (err) {
    journalRow(deps, ctx, entry.id, parsed.slug, params, 'error');
    throw err;
  }
}

// ---------------------------------------------------------------------------
// P1-3: Dual-Mode Zero-Credential SaaS Token Broker
// ---------------------------------------------------------------------------

export const OFFICIAL_SAAS_MCP_ENDPOINTS = {
  linear: 'https://mcp.linear.app/mcp',
  stripe: 'https://mcp.stripe.com',
  github: 'https://api.githubcopilot.com/mcp/',
} as const;

export type BrokerSecretSource =
  | { kind: 'sealed'; box: SecretBox; cipher: string }
  | {
      kind: 'db-secret';
      box: SecretBox;
      db: Db;
      teamId: string;
      secretIds: readonly string[];
      secretName: string;
      projectId?: string | null;
    }
  | {
      kind: 'resolver';
      ref: string;
      resolve: (ref: string) => Promise<string | null> | string | null;
    };

/**
 * Resolves the raw credential strictly at the last outbound hop and registers it
 * with Cairn's secret redactor.
 */
export async function resolveBrokerSecret(source: BrokerSecretSource): Promise<string> {
  let token: string | null = null;
  if (source.kind === 'sealed') {
    token = source.box.open(source.cipher);
  } else if (source.kind === 'db-secret') {
    token = openGrantedSecretValue(
      { db: source.db, box: source.box },
      source.teamId,
      source.secretIds,
      source.projectId ?? null,
      source.secretName,
    );
  } else {
    token = await source.resolve(source.ref);
  }
  if (token === null || token.trim() === '') {
    throw new HttpError(401, 'connector secret missing or unreadable');
  }
  registerSecretValues([token]);
  return token;
}

const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
]);

/** Strips auth headers and literal secret values from logs or error messages. */
export function sanitizeBrokerText(text: string, extraSecrets: readonly string[] = []): string {
  let cleaned = text
    .replace(
      /(authorization|proxy-authorization|x-api-key)\s*[:=]\s*(bearer\s+)?[^\s,;'"\n]+/gi,
      '$1: [REDACTED]',
    )
    .replace(/bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]');
  for (const secret of extraSecrets) {
    if (secret.length > 0) {
      cleaned = cleaned.split(secret).join('[REDACTED]');
    }
  }
  return String(redactSecrets(cleaned).value);
}

export function stripSensitiveHeaders(headers?: RequestInit['headers']): Headers {
  const out = new Headers(headers);
  for (const key of [...out.keys()]) {
    if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase())) {
      out.delete(key);
    }
  }
  return out;
}

export interface TokenBrokerFetchOptions {
  secretSource: BrokerSecretSource;
  allowedHosts?: readonly string[];
  fetchImpl?: typeof fetch;
  allowPrivateForTest?: boolean;
  dnsLookupFn?: DnsLookupFn;
  headerName?: string;
  headerPrefix?: string;
}

/**
 * Builds a last-hop `fetch` wrapper that validates SSRF + HTTPS allowlist,
 * strips caller auth headers, resolves the vault token at the outbound hop,
 * injects `Authorization: Bearer <vault_token>`, and redacts any leaked token
 * from thrown errors.
 */
export function createTokenBrokerFetch(opts: TokenBrokerFetchOptions): typeof fetch {
  const headerName = opts.headerName ?? 'Authorization';
  const headerPrefix = opts.headerPrefix ?? 'Bearer ';
  const brokerFetch = createBrokerFetch({
    allowedHosts: opts.allowedHosts ?? OFFICIAL_SAAS_MCP_HOSTS,
    ...(opts.fetchImpl !== undefined ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.allowPrivateForTest !== undefined
      ? { allowPrivateForTest: opts.allowPrivateForTest }
      : {}),
    ...(opts.dnsLookupFn !== undefined ? { dnsLookupFn: opts.dnsLookupFn } : {}),
  });

  return (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = stripSensitiveHeaders(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const token = await resolveBrokerSecret(opts.secretSource);
    headers.set(headerName, `${headerPrefix}${token}`);

    try {
      // The shared broker rejects unsafe targets and keeps redirects manual
      // for both string targets and Request objects.
      return await brokerFetch(input, { ...init, headers });
    } catch (err) {
      if (err instanceof HttpError) throw err;
      const rawMsg = err instanceof Error ? err.message : String(err);
      throw new HttpError(
        502,
        `upstream connector request failed: ${sanitizeBrokerText(rawMsg, [token])}`,
      );
    }
  }) as typeof fetch;
}
