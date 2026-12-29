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
import type { VapidKeys } from '../../integrations/notifications/push.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { proposalCardId } from '../../runtime/actions/action-proposals.js';
import { executeAction } from '../../runtime/actions/action-registry.js';
import type { ConversationStreamHub, TeamStreamHub } from '../../system/events.js';
import { localeOfTeam } from '../../system/user-locale.js';
import { announceQuestion } from '../coordinator/coordinator-questions.js';
import type { BrokerUrlSafetyOptions, DnsLookupFn } from './connector-url-safety.js';
import {
  CONNECTOR_TOOL_HYDRATE_BOUND_MS,
  callConnectorTool,
  connectorEndpointBySlug,
  hydrateMissingConnectorTools,
  type McpConnectorDeps,
} from './mcp-servers.js';

export type { BrokerUrlSafetyOptions, DnsLookupFn };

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
  subscribe?: boolean;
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

function connectorRowsFingerprint(rows: readonly ConnectorRow[]): string {
  const hash = createHash('sha256');
  for (const row of rows) {
    hash.update(
      `${row.id}\0${row.slug}\0${row.label}\0${row.status}\0${row.updatedAt}\0${JSON.stringify(row.toolsJson ?? null)}\n`,
    );
  }
  return hash.digest('hex');
}

function hasUnresolvableLocalRef(node: unknown, root: Record<string, unknown>, depth = 0): boolean {
  if (depth > 32 || node === null || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    return node.some((item) => hasUnresolvableLocalRef(item, root, depth + 1));
  }
  const rec = node as Record<string, unknown>;
  if (typeof rec.$ref === 'string') {
    const ref = rec.$ref;
    if (ref.startsWith('#/')) {
      const parts = ref
        .slice(2)
        .split('/')
        .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
      let cur: unknown = root;
      for (const part of parts) {
        if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) {
          return true;
        }
        cur = (cur as Record<string, unknown>)[part];
      }
    }
  }
  for (const val of Object.values(rec)) {
    if (hasUnresolvableLocalRef(val, root, depth + 1)) return true;
  }
  return false;
}

function canonicalConnectorInputSchema(rawSchema: unknown): Readonly<Record<string, unknown>> {
  const parameters = sanitizeToolParameters(rawSchema);
  return (
    parameters !== undefined && typeof parameters === 'object' && !Array.isArray(parameters)
      ? parameters
      : { type: 'object', properties: {} }
  ) as Readonly<Record<string, unknown>>;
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
      const inputSchema = canonicalConnectorInputSchema(tool.inputSchema);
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

const CONTAINER_SCHEMA_KEYWORDS: readonly string[] = [
  'properties',
  'items',
  'additionalItems',
  'patternProperties',
  'dependentSchemas',
  'prefixItems',
];

function formatInstanceLocation(location: string): string {
  if (!location || location === '#') return '';
  const segments = location
    .replace(/^#\/?/, '')
    .split('/')
    .filter((seg) => seg.length > 0)
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  let out = '';
  for (const seg of segments) {
    if (/^\d+$/.test(seg)) {
      out += `[${seg}]`;
    } else {
      out = out === '' ? seg : `${out}.${seg}`;
    }
  }
  return out;
}

function resolveSchemaAtPointer(schema: unknown, pointer: string): unknown {
  if (!pointer.startsWith('#/')) return undefined;
  const parts = pointer
    .slice(2)
    .split('/')
    .map((seg) => seg.replace(/~1/g, '/').replace(/~0/g, '~'));
  let cur: unknown = schema;
  for (const part of parts) {
    if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function formatValidationUnit(unit: OutputUnit, schema: unknown): string {
  const path = formatInstanceLocation(unit.instanceLocation);
  const prefix = path === '' ? '' : `${path}: `;
  if (unit.keyword === 'required') {
    const property = /"([^"]+)"/.exec(unit.error)?.[1];
    if (property !== undefined) return `${prefix}missing ${property}`;
  }
  if (unit.keyword === 'type') {
    const expected = /Expected "([^"]+)"/.exec(unit.error)?.[1];
    if (expected !== undefined) return `${prefix}expected ${expected}`;
  }
  if (unit.keyword === 'additionalProperties') {
    const property = /Property "([^"]+)"/.exec(unit.error)?.[1];
    if (property !== undefined) return `${prefix}unexpected ${property}`;
  }
  if (unit.keyword === 'enum') {
    const allowed = resolveSchemaAtPointer(schema, unit.keywordLocation);
    if (Array.isArray(allowed) && allowed.length > 0) {
      return `${prefix}must be one of ${allowed.map((v) => JSON.stringify(v)).join(', ')}`;
    }
  }
  if (unit.keyword === 'const') {
    const expected = resolveSchemaAtPointer(schema, unit.keywordLocation);
    if (expected !== undefined) {
      return `${prefix}must equal ${JSON.stringify(expected)}`;
    }
  }
  return `${prefix}${unit.error}`;
}

function validateConnectorArgs(rawSchema: unknown, params: unknown): string | null {
  if (rawSchema !== undefined && rawSchema !== null) {
    if (
      typeof rawSchema !== 'boolean' &&
      (typeof rawSchema !== 'object' || Array.isArray(rawSchema))
    ) {
      return 'tool schema must be a JSON Schema object or boolean';
    }
    if (
      typeof rawSchema === 'object' &&
      hasUnresolvableLocalRef(rawSchema, rawSchema as Record<string, unknown>)
    ) {
      return 'tool schema is not a valid JSON Schema';
    }
  }
  const effectiveSchema = (
    typeof rawSchema === 'boolean' ? rawSchema : canonicalConnectorInputSchema(rawSchema)
  ) as Schema;
  let result: ValidationResult;
  try {
    result = new Validator(effectiveSchema, '2020-12', true).validate(params);
  } catch {
    return 'tool schema is not a valid JSON Schema';
  }
  if (result.valid) return null;
  const leafUnits = result.errors.filter(
    (unit) => !CONTAINER_SCHEMA_KEYWORDS.includes(unit.keyword),
  );
  const units = leafUnits.length > 0 ? leafUnits : result.errors;
  const messages: string[] = [];
  for (const unit of units) {
    const msg = formatValidationUnit(unit, effectiveSchema);
    if (!messages.includes(msg)) messages.push(msg);
    if (messages.length >= 5) break;
  }
  return messages.length > 0 ? messages.join('; ') : 'invalid arguments';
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
      ...(ctx.subscribe !== undefined ? { subscribe: ctx.subscribe } : {}),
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

/** Strips auth headers and literal secret values from logs or error messages. */
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
]);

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
