import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { readFileSync, statSync } from 'node:fs';
import { isIP } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DetachedStdioTransport } from '@cairn/oar-runtime/stdio-mcp-proxy';
import {
  BRAND,
  CLAUDE_CONFIG_FILE_NAME,
  type CreateMcpConnectorBody,
  cachedConnectorToolsSchema,
  type MachineTokenResponse,
  type McpCatalogEntry,
  type McpConnectorAuthKind,
  type McpConnectorEndpoint,
  type McpConnectorOAuthMeta,
  type McpConnectorRecord,
  type McpConnectorStatus,
  type McpConnectorTool,
  type McpServerRecord,
  mcpCatalogEntry,
  type PatchMcpConnectorBody,
  parseClaudeMcpEntries,
  publicOrigin,
  publicUrl,
  registerSecretValues,
  type SecretBox,
  type StartMcpConnectorOAuthBody,
} from '@cairn/shared';
import { isPrivateAddress } from '@cairn/shared/private-address';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationFull,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/client';
import {
  Client,
  checkResourceAllowed,
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  OAuthError,
  ProtocolError,
  refreshAuthorization,
  registerClient,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  startAuthorization,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
import { and, asc, eq, isNotNull, isNull, sql } from 'drizzle-orm';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import type { Db } from '../../db/client.js';
import { machine, mcpConnector, project } from '../../db/schema.js';
import { envProxyOf } from '../../lib/env-proxy.js';
import { conflict, HttpError, notFound } from '../../lib/errors.js';
import type { FetchLike } from '../../lib/github.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import type { OAuthClientConfig } from '../../lib/oauth-client.js';
import { normalizeTeamMachineIds } from '../machines/team-machines.js';
import { listedProjects } from '../projects/project-scope.js';
import { assertProjectWritable } from '../projects/project-writable.js';
import { readComposioKey } from './composio.js';
import {
  allowedPrivateMcpHosts,
  createBrokerFetch,
  type DnsLookupFn,
  isBlockedHostname,
  isPrivateOrTailnetHost,
} from './connector-url-safety.js';
import { githubAppRegistration } from './github-app-registration.js';
import { connectionToken, readGithubConnectionStatus } from './github-connection.js';
import {
  assertSafeStdioCommand,
  defaultKillProcessTree,
  MCP_PASTE_PROBE_TIMEOUT_MS,
  type ParsedMcpPasteResult,
  type ParsedMcpServer,
  type PasteProbeOptions,
  type PasteProbeResult,
  parseMcpPasteWithSecretValues,
} from './mcp-paste-parser.js';

export interface McpServerDeps {
  mcpConfigPath: string;
}

export function defaultMcpConfigPath(): string {
  return join(homedir(), CLAUDE_CONFIG_FILE_NAME);
}

export interface ClaudeMcpRead {
  records: Omit<
    McpServerRecord,
    'teamId' | 'id' | 'createdBy' | 'createdAt' | 'updatedAt' | 'source' | 'status'
  >[];
  mtimeMs: number;
}

export function readClaudeMcpServers(path: string): ClaudeMcpRead {
  let text: string;
  let mtimeMs: number;
  try {
    text = readFileSync(path, 'utf8');
    mtimeMs = Math.floor(statSync(path).mtimeMs);
  } catch {
    return { records: [], mtimeMs: 0 };
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { records: [], mtimeMs };
  }
  const records: ClaudeMcpRead['records'] = [];
  for (const { key, slug, entry } of parseClaudeMcpEntries(json)) {
    if ('command' in entry) {
      const credentialKeys = Object.keys(entry.env ?? {});
      records.push({
        label: key,
        slug,
        transport: 'stdio',
        url: entry.command,
        hasCredential: credentialKeys.length > 0,
        credentialKeys,
      });
      continue;
    }
    const credentialKeys = Object.keys(entry.headers ?? {});
    records.push({
      label: key,
      slug,
      transport: 'http',
      url: publicUrl(entry.url),
      hasCredential: credentialKeys.length > 0,
      credentialKeys,
    });
  }
  return { records, mtimeMs };
}

export function listMcpServers(
  deps: McpServerDeps & Pick<McpConnectorDeps, 'db'>,
  teamId: string,
): McpServerRecord[] {
  const { records, mtimeMs } = readClaudeMcpServers(deps.mcpConfigPath);
  return [
    ...records.map((r) => ({
      ...r,
      teamId,
      id: r.slug,
      createdBy: '',
      createdAt: mtimeMs,
      updatedAt: mtimeMs,
      source: 'local' as const,
      status: null,
    })),
    ...connectorRows(deps.db, teamId).map((c) => {
      if (c.transport === 'stdio') {
        return {
          teamId,
          id: c.id,
          label: c.label,
          slug: c.slug,
          transport: 'stdio' as const,
          url: c.command ?? '',
          hasCredential: c.headerNames.length > 0,
          credentialKeys: c.headerNames,
          createdBy: '',
          createdAt: c.createdAt,
          updatedAt: c.updatedAt,
          source: 'connector' as const,
          status: c.status,
        };
      }
      return {
        teamId,
        id: c.id,
        label: c.label,
        slug: c.slug,
        transport: 'http' as const,
        url:
          c.url === null ? '' : c.authKind === 'composio' ? publicOrigin(c.url) : publicUrl(c.url),
        hasCredential: c.authKind !== 'none',
        credentialKeys: c.headerNames,
        createdBy: '',
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        source: 'connector' as const,
        status: c.status,
      };
    }),
  ];
}

const TOOL_CALL_TIMEOUT_MS = 10_000;
const MAX_TOOL_PAGES = 10;

export type GithubConnectorTarget =
  | { kind: 'new'; slug: string }
  | { kind: 'reconnect'; connectorId: string; authRevision: number };

export interface McpOAuthState {
  registrations: Map<string, OAuthClientInformationFull>;
  refreshes: Map<string, Promise<void>>;
}

export function newMcpOAuthState(): McpOAuthState {
  return { registrations: new Map(), refreshes: new Map() };
}

export type GithubAppRegistration = Readonly<{ clientId: string; slug: string }> | null;

export interface McpConnectorDeps {
  db: Db;
  box: SecretBox;
  mcpConfigPath: string;
  fetch: typeof fetch;
  oauthFetch: typeof fetch;
  oauthState: McpOAuthState;
  githubApp?: GithubAppRegistration;
  githubFetch?: FetchLike | undefined;
  oauthClient?: OAuthClientConfig | null | undefined;
  checkTimeoutMs?: number;
  dnsLookupFn?: DnsLookupFn;
}

export { allowedPrivateMcpHosts };

export function assertAllowedMcpConnectorUrl(
  rawUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const url = new URL(rawUrl);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HttpError(
      400,
      'connector url must use https (or http for an allowlisted private host)',
    );
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const allowlisted = allowedPrivateMcpHosts(env).has(host);
  if (url.protocol === 'http:') {
    if (!isPrivateOrTailnetHost(host) || !allowlisted) {
      throw new HttpError(
        400,
        `http connector url host "${host}" is not in CAIRN_ALLOW_PRIVATE_MCP_HOSTS`,
      );
    }
    return;
  }
  if (isBlockedHostname(host) && !allowlisted) {
    throw new HttpError(403, `blocked private or metadata host: ${host}`);
  }
}

/** Every connector HTTP request passes this guard before it leaves the server. */
export function brokerConnectorFetch(deps: McpConnectorDeps): typeof fetch {
  return createBrokerFetch({
    fetchImpl: deps.fetch,
    isDefaultPublicFetch: deps.fetch === publicOAuthFetch,
    allowPrivateMcpHosts: true,
    ...(deps.dnsLookupFn !== undefined ? { dnsLookupFn: deps.dnsLookupFn } : {}),
  });
}

export function githubAppOfDeps(deps: Pick<McpConnectorDeps, 'githubApp'>): GithubAppRegistration {
  return deps.githubApp === undefined ? githubAppRegistration : deps.githubApp;
}

type ConnectorRow = typeof mcpConnector.$inferSelect;

function connectorRows(db: Db, teamId: string): ConnectorRow[] {
  return db
    .select()
    .from(mcpConnector)
    .where(eq(mcpConnector.teamId, teamId))
    .orderBy(asc(mcpConnector.slug))
    .all();
}

function githubAccountOf(
  deps: Pick<McpConnectorDeps, 'db' | 'box'>,
  teamId: string,
): string | null {
  const status = readGithubConnectionStatus({ db: deps.db, box: deps.box }, teamId);
  return status.connected ? (status.login ?? null) : null;
}

export function toConnectorRecord(
  deps: Pick<McpConnectorDeps, 'db' | 'box'>,
  row: ConnectorRow,
): McpConnectorRecord {
  return {
    id: row.id,
    teamId: row.teamId,
    slug: row.slug,
    label: row.label,
    catalogId: row.catalogId,
    transport: row.transport,
    url:
      row.url === null
        ? null
        : row.authKind === 'composio'
          ? publicOrigin(row.url)
          : publicUrl(row.url),
    command: row.command ?? null,
    args: row.args ?? null,
    envKeys: row.transport === 'stdio' ? row.headerNames : [],
    scope: row.scope,
    projectId: row.projectId ?? null,
    enabled: row.enabled,
    machineIds: row.machineIds ?? null,
    origin: row.origin,
    sourceHarness: row.sourceHarness ?? null,
    sourceMachineId: row.sourceMachineId ?? null,
    machineAvailability: row.machineAvailability ?? undefined,
    headerNames: row.headerNames,
    authKind: row.authKind,
    account: row.authKind === 'github-app' ? githubAccountOf(deps, row.teamId) : null,
    status: row.status,
    statusReason: row.statusReason,
    toolCount: row.toolCount,
    checkedAt: row.checkedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function connectorRow(
  deps: Pick<McpConnectorDeps, 'db'>,
  teamId: string,
  id: string,
): ConnectorRow {
  const row = deps.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.id, id), eq(mcpConnector.teamId, teamId)))
    .get();
  if (!row) throw notFound(`mcp connector ${id}`);
  return row;
}

function openHeaders(deps: McpConnectorDeps, row: ConnectorRow): Record<string, string> {
  if (row.authKind === 'composio') {
    const key = readComposioKey(deps, row.teamId);
    return key === null ? {} : { 'x-api-key': key };
  }
  return row.valuesCipher === null
    ? {}
    : (JSON.parse(deps.box.open(row.valuesCipher)) as Record<string, string>);
}

interface ConnectorTarget {
  url: string;
  headers: Record<string, string>;
}

function catalogTarget(
  entry: McpCatalogEntry,
  token: string | undefined,
  options: Record<string, string>,
  oauth = false,
): ConnectorTarget {
  if (oauth && !entry.auth.includes('oauth'))
    throw new HttpError(400, `${entry.name} does not offer browser sign-in`);
  if (token !== undefined && !entry.auth.includes('token'))
    throw new HttpError(400, `${entry.name} does not take a token`);
  if (!oauth && token === undefined && !entry.auth.includes('none'))
    throw new HttpError(400, `${entry.name} needs a token`);
  const url = new URL(entry.url);
  const headers: Record<string, string> =
    token === undefined ? {} : { Authorization: `Bearer ${token}` };
  for (const [id, value] of Object.entries(options)) {
    const option = entry.options.find((o) => o.id === id);
    if (!option) throw new HttpError(400, `${entry.name} has no option ${id}`);
    if (option.input === 'flag' ? value !== 'true' : value.trim() === '')
      throw new HttpError(400, `option ${id} has an invalid value`);
    if (option.kind === 'query') url.searchParams.set(option.name, value.trim());
    else headers[option.name] = value.trim();
  }
  return { url: url.toString(), headers };
}

function catalogState(
  entry: McpCatalogEntry,
  row: ConnectorRow,
  headers: Record<string, string>,
): { token: string | undefined; options: Record<string, string> } {
  if (row.url === null) return { token: undefined, options: {} };
  const url = new URL(row.url);
  const options: Record<string, string> = {};
  for (const option of entry.options) {
    const value =
      option.kind === 'query' ? url.searchParams.get(option.name) : headers[option.name];
    if (value != null) options[option.id] = value;
  }
  const auth = headers.Authorization;
  return { token: auth?.startsWith('Bearer ') ? auth.slice(7) : undefined, options };
}

function localSlugs(deps: McpConnectorDeps, teamId: string): Set<string> {
  const slugs = new Set(readClaudeMcpServers(deps.mcpConfigPath).records.map((r) => r.slug));
  for (const { capabilities } of deps.db
    .select({ capabilities: machine.capabilities })
    .from(machine)
    .where(eq(machine.teamId, teamId))
    .all()) {
    for (const slug of capabilities?.mcpServers ?? []) slugs.add(slug.toLowerCase());
  }
  return slugs;
}

function sealHeaders(deps: McpConnectorDeps, headers: Record<string, string>) {
  registerSecretValues(Object.values(headers));
  return {
    headerNames: Object.keys(headers),
    valuesCipher: Object.keys(headers).length === 0 ? null : deps.box.seal(JSON.stringify(headers)),
  };
}

function staticAuthKind(headers: Record<string, string>): McpConnectorAuthKind {
  return Object.keys(headers).length === 0 ? 'none' : 'static';
}

export function assertSlugFree(deps: McpConnectorDeps, teamId: string, slug: string): void {
  if (localSlugs(deps, teamId).has(slug))
    throw conflict(`${slug} is already a local MCP server; choose another name`);
  const taken = deps.db
    .select({ id: mcpConnector.id })
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.slug, slug)))
    .get();
  if (taken) throw conflict(`connector ${slug} already exists`);
}

export const UNCHECKED = {
  status: 'unchecked',
  statusReason: null,
  toolCount: null,
  toolsJson: null,
  checkedAt: null,
} as const;

export function openStdioEnv(
  deps: Pick<McpConnectorDeps, 'box'>,
  row: ConnectorRow,
): Record<string, string> {
  if (row.valuesCipher === null) return {};
  try {
    return JSON.parse(deps.box.open(row.valuesCipher)) as Record<string, string>;
  } catch {
    return {};
  }
}

export function openConnectorHeaders(
  deps: McpConnectorDeps,
  row: ConnectorRow,
): Record<string, string> {
  if (row.transport === 'stdio') return {};
  return openHeaders(deps, row);
}

export function listMcpConnectors(
  deps: Pick<McpConnectorDeps, 'db' | 'box'>,
  teamId: string,
): McpConnectorRecord[] {
  return connectorRows(deps.db, teamId).map((row) => toConnectorRecord(deps, row));
}

function sealStdioEnv(deps: McpConnectorDeps, env: Record<string, string>) {
  registerSecretValues(Object.values(env));
  return {
    headerNames: Object.keys(env),
    valuesCipher: Object.keys(env).length === 0 ? null : deps.box.seal(JSON.stringify(env)),
  };
}

function resolveConnectorScope(
  db: Db,
  teamId: string,
  scope: 'global' | 'project',
  projectId: string | null | undefined,
): { scope: 'global' | 'project'; projectId: string | null } {
  if (scope !== 'project') return { scope: 'global', projectId: null };
  const trimmed = projectId?.trim() ?? '';
  if (trimmed === '') throw new HttpError(400, 'projectId is required when scope is project');
  const owned = db
    .select({ id: project.id })
    .from(project)
    .where(and(eq(project.id, trimmed), listedProjects(teamId)))
    .get();
  if (!owned) throw notFound(`project ${trimmed}`);
  assertProjectWritable(db, teamId, trimmed);
  return { scope: 'project', projectId: trimmed };
}

export function createMcpConnector(
  deps: McpConnectorDeps,
  teamId: string,
  body: CreateMcpConnectorBody,
): McpConnectorRecord {
  const now = nowMs();
  const id = newRecordId();
  const resolvedScope = resolveConnectorScope(
    deps.db,
    teamId,
    body.scope ?? 'global',
    body.projectId,
  );
  if (body.kind === 'stdio') {
    const safe = assertSafeStdioCommand(body.command, body.args ?? []);
    assertSlugFree(deps, teamId, body.slug);
    deps.db
      .insert(mcpConnector)
      .values({
        id,
        teamId,
        slug: body.slug,
        label: body.label,
        catalogId: null,
        transport: 'stdio',
        url: null,
        command: safe.command,
        args: safe.args,
        scope: resolvedScope.scope,
        projectId: resolvedScope.projectId,
        enabled: body.enabled ?? true,
        machineIds: normalizeTeamMachineIds(deps.db, teamId, body.machineIds) ?? null,
        origin: 'cairn',
        ...sealStdioEnv(deps, body.env ?? {}),
        authKind: 'none',
        status: UNCHECKED.status,
        statusReason: null,
        toolCount: null,
        checkedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    return toConnectorRecord(deps, connectorRow(deps, teamId, id));
  }

  let label: string;
  let target: ConnectorTarget;
  if (body.kind === 'catalog') {
    const entry = mcpCatalogEntry(body.catalogId);
    if (!entry) throw notFound(`catalog entry ${body.catalogId}`);
    label = entry.name;
    target = catalogTarget(entry, body.token, body.options ?? {});
  } else {
    label = body.label;
    target = { url: body.url, headers: body.headers ?? {} };
  }
  assertSlugFree(deps, teamId, body.slug);
  assertAllowedMcpConnectorUrl(target.url);
  deps.db
    .insert(mcpConnector)
    .values({
      id,
      teamId,
      slug: body.slug,
      label,
      catalogId: body.kind === 'catalog' ? body.catalogId : null,
      transport: 'http',
      url: target.url,
      command: null,
      args: null,
      scope: resolvedScope.scope,
      projectId: resolvedScope.projectId,
      enabled: body.enabled ?? true,
      machineIds: normalizeTeamMachineIds(deps.db, teamId, body.machineIds) ?? null,
      origin: 'cairn',
      ...sealHeaders(deps, target.headers),
      authKind: staticAuthKind(target.headers),
      status: UNCHECKED.status,
      statusReason: null,
      toolCount: null,
      checkedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .run();
  return toConnectorRecord(deps, connectorRow(deps, teamId, id));
}

export function updateMcpConnector(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
  patch: PatchMcpConnectorBody,
): { record: McpConnectorRecord; targetChanged: boolean } {
  const row = connectorRow(deps, teamId, id);
  if (row.projectId !== null) assertProjectWritable(deps.db, teamId, row.projectId);
  const oauth = row.authKind === 'oauth';
  if (
    row.authKind === 'github-app' &&
    (patch.token !== undefined ||
      patch.headers !== undefined ||
      patch.options !== undefined ||
      patch.url !== undefined)
  )
    throw new HttpError(400, 'this connector signs in with GitHub; reconnect it instead');
  if (
    row.authKind === 'composio' &&
    (patch.token !== undefined ||
      patch.headers !== undefined ||
      patch.options !== undefined ||
      patch.url !== undefined)
  )
    throw new HttpError(400, 'this connector is managed by Composio; reconnect it instead');
  let target: ConnectorTarget | null = null;
  let stdioPatch: { command: string; args: string[] } | null = null;
  let stdioEnvPatch: ReturnType<typeof sealStdioEnv> | null = null;
  let dropTokens = false;
  const entry = row.catalogId === null ? undefined : mcpCatalogEntry(row.catalogId);
  if (oauth && (patch.token !== undefined || patch.headers !== undefined))
    throw new HttpError(400, 'this connector signs in with the browser; reconnect it instead');
  if (entry) {
    if (patch.url !== undefined || patch.headers !== undefined)
      throw new HttpError(
        400,
        'a catalog connector takes a token and options, not a url or headers',
      );
    if (patch.token !== undefined || patch.options !== undefined) {
      const current = catalogState(entry, row, openHeaders(deps, row));
      const options = patch.options ?? current.options;
      target = catalogTarget(
        entry,
        patch.token ?? current.token,
        oauth ? { ...entry.oauthOptions, ...options } : options,
        oauth,
      );
    }
  } else if (oauth) {
    if (patch.options !== undefined)
      throw new HttpError(400, 'a custom connector takes a url, not options');
    if (patch.url !== undefined) {
      target = { url: patch.url, headers: {} };
      dropTokens = row.url === null || new URL(patch.url).origin !== new URL(row.url).origin;
    }
  } else if (row.transport === 'stdio') {
    if (patch.command !== undefined || patch.args !== undefined) {
      const nextCommand = patch.command ?? row.command ?? '';
      const nextArgs = patch.args ?? row.args ?? [];
      stdioPatch = assertSafeStdioCommand(nextCommand, nextArgs);
    }
    if (patch.env !== undefined) {
      stdioEnvPatch = sealStdioEnv(deps, patch.env);
    }
  } else {
    if (patch.token !== undefined || patch.options !== undefined)
      throw new HttpError(
        400,
        'a custom connector takes a url and headers, not a token or options',
      );
    if (patch.url !== undefined || patch.headers !== undefined) {
      const url = patch.url ?? row.url;
      if (url === null) throw new HttpError(400, 'this connector has no url');
      if (
        new URL(url).origin !== (row.url === null ? '' : new URL(row.url).origin) &&
        patch.headers === undefined
      )
        throw new HttpError(400, 'a new origin needs its headers again');
      target = { url, headers: patch.headers ?? openHeaders(deps, row) };
    }
  }
  if (target !== null) {
    assertAllowedMcpConnectorUrl(target.url);
  }
  const resolvedScope =
    patch.scope !== undefined || patch.projectId !== undefined
      ? resolveConnectorScope(
          deps.db,
          teamId,
          patch.scope ?? row.scope,
          patch.projectId !== undefined ? patch.projectId : row.projectId,
        )
      : null;
  deps.db
    .update(mcpConnector)
    .set({
      ...(patch.label !== undefined ? { label: patch.label } : {}),
      ...(resolvedScope !== null
        ? { scope: resolvedScope.scope, projectId: resolvedScope.projectId }
        : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.machineIds !== undefined
        ? { machineIds: normalizeTeamMachineIds(deps.db, teamId, patch.machineIds) ?? null }
        : {}),
      ...(stdioPatch !== null ? { command: stdioPatch.command, args: stdioPatch.args } : {}),
      ...(stdioEnvPatch !== null ? stdioEnvPatch : {}),
      ...(target !== null
        ? {
            url: target.url,
            ...sealHeaders(deps, target.headers),
            ...(oauth ? {} : { authKind: staticAuthKind(target.headers) }),
            ...UNCHECKED,
          }
        : {}),
      ...(dropTokens
        ? { oauthMeta: null, oauthCipher: null, authRevision: row.authRevision + 1 }
        : {}),
      updatedAt: Math.max(nowMs(), row.updatedAt + 1),
    })
    .where(eq(mcpConnector.id, row.id))
    .run();
  return {
    record: toConnectorRecord(deps, connectorRow(deps, teamId, id)),
    targetChanged: target !== null,
  };
}

export function deleteMcpConnector(deps: McpConnectorDeps, teamId: string, id: string): boolean {
  const row = deps.db
    .select({ projectId: mcpConnector.projectId })
    .from(mcpConnector)
    .where(and(eq(mcpConnector.id, id), eq(mcpConnector.teamId, teamId)))
    .get();
  if (row === undefined) return false;
  if (row.projectId !== null) assertProjectWritable(deps.db, teamId, row.projectId);
  return (
    deps.db
      .delete(mcpConnector)
      .where(and(eq(mcpConnector.id, id), eq(mcpConnector.teamId, teamId)))
      .run().changes > 0
  );
}

interface ProbeResult {
  status: Exclude<McpConnectorStatus, 'unchecked'>;
  statusReason: string | null;
  toolCount: number | null;
  tools: McpConnectorTool[] | null;
}

function probeFailure(err: unknown): ProbeResult {
  const status = err instanceof SdkHttpError ? err.status : undefined;
  if (err instanceof UnauthorizedError || status === 401)
    return { status: 'needs_auth', statusReason: 'unauthorized', toolCount: null, tools: null };
  if (status === 403)
    return { status: 'needs_auth', statusReason: 'forbidden', toolCount: null, tools: null };
  if (err instanceof SdkError && err.code === SdkErrorCode.RequestTimeout)
    return { status: 'error', statusReason: 'timeout', toolCount: null, tools: null };
  if (typeof status === 'number' && status > 0)
    return { status: 'error', statusReason: `http_${status}`, toolCount: null, tools: null };
  return { status: 'error', statusReason: 'unreachable', toolCount: null, tools: null };
}

async function listAllTools(
  client: Client,
  options: { timeout?: number; signal?: AbortSignal },
): Promise<McpConnectorTool[]> {
  const tools: McpConnectorTool[] = [];
  const seenNames = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
    const result = await client.request(
      { method: 'tools/list', params: cursor === undefined ? {} : { cursor } },
      options,
    );
    for (const tool of result.tools) {
      if (seenNames.has(tool.name)) continue;
      seenNames.add(tool.name);
      tools.push(tool as McpConnectorTool);
    }
    cursor = result.nextCursor;
    if (cursor === undefined) break;
  }
  return tools;
}

interface HttpProbeOutcome {
  result: ProbeResult;
  // Set when the failure is an HTTP status (401/403/other), for the paste route's wording.
  httpStatus?: number;
  message?: string;
}

// The one HTTP probe: initialize, then every tools/list page, one deadline, one error
// classification. The add-path check and the paste probe both map its outcome.
async function probeHttpMcp(
  fetchFn: typeof fetch,
  url: string,
  headers: Record<string, string>,
  timeout: number,
): Promise<HttpProbeOutcome> {
  const deadline = AbortSignal.timeout(timeout);
  const client = new Client({ name: BRAND.cliCommandName, version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers },
    fetch: (input, init) =>
      fetchFn(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      }),
  });
  try {
    await client.connect(transport, { timeout });
    const tools = await listAllTools(client, { timeout });
    return {
      result: { status: 'connected', statusReason: null, toolCount: tools.length, tools },
    };
  } catch (err) {
    const result: ProbeResult = deadline.aborted
      ? { status: 'error', statusReason: 'timeout', toolCount: null, tools: null }
      : probeFailure(err);
    const status = err instanceof SdkHttpError ? err.status : undefined;
    return {
      result,
      ...(err instanceof UnauthorizedError || status === 401
        ? { httpStatus: 401 }
        : typeof status === 'number' && status > 0
          ? { httpStatus: status }
          : {}),
      ...(err instanceof Error ? { message: err.message } : {}),
    };
  } finally {
    await client.close().catch(() => {});
  }
}

async function probeMcpServer(
  deps: McpConnectorDeps,
  url: string,
  headers: Record<string, string>,
): Promise<ProbeResult> {
  const outcome = await probeHttpMcp(
    brokerConnectorFetch(deps),
    url,
    headers,
    deps.checkTimeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS,
  );
  return outcome.result;
}

interface OAuthSecrets {
  client: OAuthClientInformationFull;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
}

function openOAuth(deps: McpConnectorDeps, row: ConnectorRow): OAuthSecrets | null {
  return row.oauthCipher === null
    ? null
    : (JSON.parse(deps.box.open(row.oauthCipher)) as OAuthSecrets);
}

function bearerOf(
  deps: McpConnectorDeps,
  row: ConnectorRow,
): { accessToken: string; expiresAt: number | null } | null {
  return openOAuth(deps, row);
}

async function githubAppBearer(
  deps: McpConnectorDeps,
  teamId: string,
): Promise<{ accessToken: string; expiresAt: number | null } | null> {
  const access = await connectionToken(
    {
      db: deps.db,
      box: deps.box,
      githubFetch: deps.githubFetch ?? deps.oauthFetch,
      oauthClient: deps.oauthClient,
    },
    teamId,
  );
  return 'token' in access ? { accessToken: access.token, expiresAt: null } : null;
}

function signInBearer(
  deps: McpConnectorDeps,
  row: ConnectorRow,
): Promise<{ accessToken: string; expiresAt: number | null } | null> {
  return row.authKind === 'github-app'
    ? githubAppBearer(deps, row.teamId)
    : Promise.resolve(bearerOf(deps, row));
}

const signsIn = (row: ConnectorRow) => row.authKind === 'oauth' || row.authKind === 'github-app';

function sealOAuth(
  deps: McpConnectorDeps,
  client: OAuthClientInformationFull,
  tokens: OAuthTokens,
  previousRefresh: string | null,
): string {
  registerSecretValues([tokens.access_token, tokens.refresh_token ?? previousRefresh ?? '']);
  const secrets: OAuthSecrets = {
    client,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token ?? previousRefresh,
    expiresAt: tokens.expires_in === undefined ? null : nowMs() + tokens.expires_in * 1000,
  };
  return deps.box.seal(JSON.stringify(secrets));
}

export async function checkMcpConnector(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
): Promise<McpConnectorRecord> {
  let row = connectorRow(deps, teamId, id);
  if (row.status === 'revoked' || row.url === null) return toConnectorRecord(deps, row);
  let result: ProbeResult;
  if (signsIn(row)) {
    if (row.authKind !== 'github-app') {
      const before = bearerOf(deps, row);
      if (before?.expiresAt != null && before.expiresAt <= nowMs()) {
        await refreshMcpConnectorToken(deps, teamId, id);
        row = connectorRow(deps, teamId, id);
        if (row.url === null) return toConnectorRecord(deps, row);
      }
    }
    const secrets = await signInBearer(deps, row);
    if (secrets === null) {
      result = {
        status: 'needs_auth',
        statusReason: 'reconnect',
        toolCount: null,
        tools: null,
      };
    } else if (secrets.expiresAt !== null && secrets.expiresAt <= nowMs()) {
      return toConnectorRecord(deps, row);
    } else {
      const usedGeneration = row.tokenGeneration;
      result = await probeMcpServer(deps, row.url, {
        ...openHeaders(deps, row),
        Authorization: `Bearer ${secrets.accessToken}`,
      });
      if (result.statusReason === 'unauthorized' && row.authKind === 'oauth') {
        await refreshMcpConnectorToken(deps, teamId, id, { expectedGeneration: usedGeneration });
        row = connectorRow(deps, teamId, id);
        const replayedSecrets = row.url === null ? null : await signInBearer(deps, row);
        if (
          row.url !== null &&
          replayedSecrets !== null &&
          (replayedSecrets.expiresAt === null || replayedSecrets.expiresAt > nowMs())
        ) {
          result = await probeMcpServer(deps, row.url, {
            ...openHeaders(deps, row),
            Authorization: `Bearer ${replayedSecrets.accessToken}`,
          });
        }
      }
      if (row.authKind === 'github-app' && result.statusReason === 'forbidden')
        result = { ...result, status: 'error' };
    }
  } else {
    result = await probeMcpServer(deps, row.url, openHeaders(deps, row));
  }
  deps.db
    .update(mcpConnector)
    .set({
      status: result.status,
      statusReason: result.statusReason,
      toolCount: result.toolCount,
      ...(result.tools === null ? {} : { toolsJson: result.tools }),
      checkedAt: nowMs(),
    })
    .where(
      and(
        eq(mcpConnector.id, row.id),
        eq(mcpConnector.updatedAt, row.updatedAt),
        eq(mcpConnector.authRevision, row.authRevision),
        eq(mcpConnector.tokenGeneration, row.tokenGeneration),
      ),
    )
    .run();
  return toConnectorRecord(deps, connectorRow(deps, teamId, id));
}

const OAUTH_TIMEOUT_MS = 10_000;

function publicLookup(
  hostname: string,
  options: LookupOptions,
  callback: (
    err: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
): void {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, []);
    const first = addresses[0];
    if (first === undefined || addresses.some((a) => isPrivateAddress(a.address)))
      return callback(new Error(`${hostname} resolves to a non-public address`), []);
    if (options.all) return callback(null, addresses);
    return callback(null, first.address, first.family);
  });
}

const requirePublicHost = (hostname: string) =>
  new Promise<void>((resolve, reject) =>
    publicLookup(hostname.replace(/^\[|\]$/g, ''), { all: true }, (err) =>
      err ? reject(err) : resolve(),
    ),
  );

export function createPublicOAuthFetch(env: NodeJS.ProcessEnv): typeof fetch {
  const proxy = envProxyOf(env);
  const connect = { lookup: publicLookup };
  const dispatcher =
    proxy === null ? new Agent({ connect }) : new EnvHttpProxyAgent({ ...proxy, connect });
  return (async (input: string | URL, init?: RequestInit) => {
    if (proxy !== null) await requirePublicHost(new URL(input).hostname);
    return undiciFetch(input, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher,
    });
  }) as unknown as typeof fetch;
}

export const publicOAuthFetch = createPublicOAuthFetch(process.env);

export function guardedOAuthFetch(deps: McpConnectorDeps): typeof fetch {
  return (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.protocol !== 'https:')
      return Promise.reject(new Error('oauth endpoints must be https'));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) !== 0 && isPrivateAddress(host))
      return Promise.reject(new Error('oauth endpoints must be public'));
    const deadline = AbortSignal.timeout(deps.checkTimeoutMs ?? OAUTH_TIMEOUT_MS);
    return deps.oauthFetch(url, {
      ...init,
      redirect: 'manual',
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    });
  };
}

export type McpOAuthTarget =
  | {
      kind: 'new';
      slug: string;
      label: string;
      catalogId: string | null;
      url: string;
      headers: Record<string, string>;
    }
  | { kind: 'reconnect'; connectorId: string; authRevision: number };

export interface McpOAuthPending {
  target: McpOAuthTarget;
  meta: McpConnectorOAuthMeta;
  expectedIssuer: string;
  metadata: AuthorizationServerMetadata;
  client: OAuthClientInformationFull;
  codeVerifier: string;
  issRequired: boolean;
}

export class McpOAuthError extends Error {
  constructor(readonly reason: 'issuer' | 'exchange' | 'conflict') {
    super(`mcp connector oauth ${reason}`);
    this.name = 'McpOAuthError';
  }
}

function oauthTarget(
  deps: McpConnectorDeps,
  teamId: string,
  body: StartMcpConnectorOAuthBody,
): { target: McpOAuthTarget; url: string; custom: boolean; scope?: string } {
  if (body.kind === 'reconnect') {
    const row = connectorRow(deps, teamId, body.connectorId);
    if (row.authKind !== 'oauth' || row.url === null)
      throw new HttpError(400, 'only a browser sign-in connector can reconnect');
    const entry = row.catalogId === null ? undefined : mcpCatalogEntry(row.catalogId);
    const scope = entry?.oauthScope;
    return {
      target: { kind: 'reconnect', connectorId: row.id, authRevision: row.authRevision },
      url: row.url,
      custom: entry === undefined,
      ...(scope === undefined ? {} : { scope }),
    };
  }
  assertSlugFree(deps, teamId, body.slug);
  if (body.kind === 'custom')
    return {
      target: {
        kind: 'new',
        slug: body.slug,
        label: body.label,
        catalogId: null,
        url: body.url,
        headers: {},
      },
      url: body.url,
      custom: true,
    };
  const entry = mcpCatalogEntry(body.catalogId);
  if (!entry) throw notFound(`catalog entry ${body.catalogId}`);
  const built = catalogTarget(entry, undefined, { ...entry.oauthOptions, ...body.options }, true);
  return {
    target: {
      kind: 'new',
      slug: body.slug,
      label: entry.name,
      catalogId: entry.id,
      url: built.url,
      headers: built.headers,
    },
    url: built.url,
    custom: false,
    ...(entry.oauthScope === undefined ? {} : { scope: entry.oauthScope }),
  };
}

function redirectFor(origin: string): { redirectUri: string; applicationType: 'native' | 'web' } {
  if (!URL.canParse(origin)) throw new HttpError(400, 'the request has no usable origin');
  const url = new URL(origin);
  const loopback =
    url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !loopback)
    throw new HttpError(400, 'browser sign-in needs an https or loopback address; use a token');
  return {
    redirectUri: `${url.origin}/api/oauth/callback`,
    applicationType: loopback ? 'native' : 'web',
  };
}

async function discoverAuthServer(
  fetchFn: typeof fetch,
  serverUrl: string,
): Promise<{ asUrl: string; resource: URL; scope: string | null }> {
  const server = new URL(serverUrl);
  try {
    const prm = await discoverOAuthProtectedResourceMetadata(serverUrl, {}, fetchFn);
    if (!checkResourceAllowed({ requestedResource: server, configuredResource: prm.resource }))
      throw new HttpError(400, 'the server names a resource that does not match its url');
    const asUrl = prm.authorization_servers?.[0];
    return {
      asUrl: asUrl ?? server.origin,
      resource: new URL(prm.resource),
      scope: prm.scopes_supported?.join(' ') || null,
    };
  } catch (err) {
    if (err instanceof HttpError) throw err;
    return {
      asUrl: server.origin,
      resource: new URL(`${server.origin}${server.pathname}`),
      scope: null,
    };
  }
}

function registrationKey(issuer: string, redirectUri: string): string {
  return `${issuer}\n${redirectUri}`;
}

function forgetClient(deps: McpConnectorDeps, key: string, clientId: string): void {
  if (deps.oauthState.registrations.get(key)?.client_id === clientId)
    deps.oauthState.registrations.delete(key);
}

function usableClient(client: OAuthClientInformationFull | undefined) {
  const expires = client?.client_secret_expires_at;
  return expires === undefined || expires === 0 || expires * 1000 > nowMs() ? client : undefined;
}

async function oauthClient(
  deps: McpConnectorDeps,
  fetchFn: typeof fetch,
  input: {
    asUrl: string;
    metadata: AuthorizationServerMetadata;
    redirectUri: string;
    applicationType: 'native' | 'web';
  },
): Promise<OAuthClientInformationFull> {
  const key = registrationKey(input.metadata.issuer, input.redirectUri);
  const cached = usableClient(deps.oauthState.registrations.get(key));
  if (cached) return cached;
  const clientMetadata = {
    client_name: BRAND.manifestName,
    redirect_uris: [input.redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
    application_type: input.applicationType,
  } satisfies OAuthClientMetadata & { application_type: string };
  let client: OAuthClientInformationFull;
  try {
    client = await registerClient(input.asUrl, {
      metadata: input.metadata,
      clientMetadata,
      fetchFn,
    });
  } catch {
    throw new HttpError(502, 'the authorization server refused to register Cairn');
  }
  deps.oauthState.registrations.set(key, client);
  return client;
}

export async function prepareMcpConnectorOAuth(
  deps: McpConnectorDeps,
  teamId: string,
  input: { body: StartMcpConnectorOAuthBody; origin: string; state: string },
): Promise<{ authorizationUrl: string; pending: McpOAuthPending }> {
  const { target, url, custom, scope: catalogScope } = oauthTarget(deps, teamId, input.body);
  const { redirectUri, applicationType } = redirectFor(input.origin);
  const fetchFn = guardedOAuthFetch(deps);
  const discovered = await discoverAuthServer(fetchFn, url);
  const { asUrl, resource } = discovered;
  const scope = catalogScope ?? discovered.scope;
  let issAdvertised = false;
  const metadataFetch: typeof fetch = async (request, init) => {
    const res = await fetchFn(request, init);
    if (res.ok) {
      const raw: unknown = await res
        .clone()
        .json()
        .catch(() => null);
      issAdvertised =
        typeof raw === 'object' &&
        raw !== null &&
        'authorization_response_iss_parameter_supported' in raw &&
        raw.authorization_response_iss_parameter_supported === true;
    }
    return res;
  };
  let metadata: AuthorizationServerMetadata | undefined;
  try {
    metadata = await discoverAuthorizationServerMetadata(asUrl, { fetchFn: metadataFetch });
  } catch {
    metadata = undefined;
  }
  if (metadata === undefined)
    throw new HttpError(400, 'this server does not offer browser sign-in; use a token');
  if (!metadata.code_challenge_methods_supported?.includes('S256'))
    throw new HttpError(400, 'the authorization server does not support PKCE S256');
  if (metadata.registration_endpoint === undefined)
    throw new HttpError(400, 'the authorization server needs your own OAuth app');
  if (!URL.canParse(metadata.issuer) || new URL(metadata.issuer).origin !== new URL(asUrl).origin)
    throw new HttpError(400, 'the authorization server metadata names another issuer');
  if (
    !URL.canParse(metadata.authorization_endpoint) ||
    new URL(metadata.authorization_endpoint).protocol !== 'https:'
  )
    throw new HttpError(400, 'the authorization endpoint must be https');
  if (custom && !issAdvertised)
    throw new HttpError(
      400,
      'a custom server must name its issuer on the sign-in answer (RFC 9207); use headers',
    );
  const client = await oauthClient(deps, fetchFn, {
    asUrl,
    metadata,
    redirectUri,
    applicationType,
  });
  const { authorizationUrl, codeVerifier } = await startAuthorization(asUrl, {
    metadata,
    clientInformation: client,
    redirectUrl: redirectUri,
    ...(scope === null ? {} : { scope }),
    state: input.state,
    resource,
  });
  return {
    authorizationUrl: authorizationUrl.toString(),
    pending: {
      target,
      meta: {
        issuer: metadata.issuer,
        authorizationServerUrl: asUrl,
        authorizationEndpoint: metadata.authorization_endpoint,
        tokenEndpoint: metadata.token_endpoint,
        tokenAuthMethods: metadata.token_endpoint_auth_methods_supported ?? [],
        resource: resource.href,
        redirectUri,
        scope,
      },
      expectedIssuer: metadata.issuer,
      metadata,
      client,
      codeVerifier,
      issRequired: issAdvertised,
    },
  };
}

export async function completeMcpConnectorOAuth(
  deps: McpConnectorDeps,
  teamId: string,
  pending: McpOAuthPending,
  input: { code: string; iss: string | undefined },
): Promise<string> {
  const expectedIssuer = pending.expectedIssuer ?? pending.meta.issuer;
  if (input.iss === undefined ? pending.issRequired : input.iss !== expectedIssuer)
    throw new McpOAuthError('issuer');
  let tokens: OAuthTokens;
  try {
    tokens = await exchangeAuthorization(pending.meta.authorizationServerUrl, {
      metadata: pending.metadata,
      clientInformation: pending.client,
      authorizationCode: input.code,
      iss: input.iss,
      codeVerifier: pending.codeVerifier,
      redirectUri: pending.meta.redirectUri,
      resource: new URL(pending.meta.resource),
      fetchFn: guardedOAuthFetch(deps),
    });
  } catch (err) {
    if (err instanceof OAuthError && err.code === 'invalid_client')
      forgetClient(
        deps,
        registrationKey(pending.meta.issuer, pending.meta.redirectUri),
        pending.client.client_id,
      );
    throw new McpOAuthError('exchange');
  }
  const meta = { ...pending.meta, scope: tokens.scope ?? pending.meta.scope };
  const oauthCipher = sealOAuth(deps, pending.client, tokens, null);
  const now = nowMs();
  const { target } = pending;
  let id: string;
  if (target.kind === 'new') {
    try {
      assertSlugFree(deps, teamId, target.slug);
    } catch {
      throw new McpOAuthError('conflict');
    }
    id = newRecordId();
    deps.db
      .insert(mcpConnector)
      .values({
        id,
        teamId,
        slug: target.slug,
        label: target.label,
        catalogId: target.catalogId,
        url: target.url,
        ...sealHeaders(deps, target.headers),
        authKind: 'oauth',
        oauthMeta: meta,
        oauthCipher,
        authRevision: 1,
        tokenGeneration: 1,
        ...UNCHECKED,
        createdAt: now,
        updatedAt: now,
      })
      .run();
  } else {
    id = target.connectorId;
    const row = deps.db
      .select()
      .from(mcpConnector)
      .where(and(eq(mcpConnector.id, id), eq(mcpConnector.teamId, teamId)))
      .get();
    const changed =
      row !== undefined &&
      deps.db
        .update(mcpConnector)
        .set({
          oauthMeta: meta,
          oauthCipher,
          authRevision: target.authRevision + 1,
          tokenGeneration: sql`${mcpConnector.tokenGeneration} + 1`,
          ...UNCHECKED,
          updatedAt: Math.max(now, row.updatedAt + 1),
        })
        .where(
          and(
            eq(mcpConnector.id, id),
            eq(mcpConnector.authKind, 'oauth'),
            eq(mcpConnector.authRevision, target.authRevision),
          ),
        )
        .run().changes > 0;
    if (!changed) throw new McpOAuthError('conflict');
  }
  try {
    await checkMcpConnector(deps, teamId, id);
  } catch (err) {
    if (!(err instanceof HttpError)) throw err;
  }
  return id;
}

export function connectorSlugs(db: Db, teamId: string): string[] {
  return db
    .select({ slug: mcpConnector.slug })
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.transport, 'http')))
    .all()
    .map((row) => row.slug);
}

const TOKEN_PATH_REFRESH_LEAD_MS = 10 * 60_000;
const TOKEN_PATH_REFRESH_BOUND_MS = 5_000;

async function boundedRefresh(deps: McpConnectorDeps, teamId: string, id: string): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, TOKEN_PATH_REFRESH_BOUND_MS);
  });
  try {
    await Promise.race([refreshMcpConnectorToken(deps, teamId, id).catch(() => {}), bound]);
  } finally {
    clearTimeout(timer);
  }
}

async function deliverableConnector(
  deps: McpConnectorDeps,
  teamId: string,
  row: ConnectorRow,
): Promise<McpConnectorEndpoint | null> {
  if (!row.enabled || row.status === 'needs_auth' || row.status === 'revoked') return null;
  if (row.url === null) return null;
  const headers = openHeaders(deps, row);
  if (!signsIn(row)) return { slug: row.slug, transport: 'http', url: row.url, headers };
  if (row.authKind !== 'github-app') {
    const before = bearerOf(deps, row);
    if (before?.expiresAt != null && before.expiresAt - nowMs() < TOKEN_PATH_REFRESH_LEAD_MS) {
      await boundedRefresh(deps, teamId, row.id);
    }
  }
  const current = connectorRow(deps, teamId, row.id);
  const secrets = await signInBearer(deps, current);
  if (current.status === 'needs_auth' || secrets === null || current.url === null) return null;
  if (secrets.expiresAt !== null && secrets.expiresAt <= nowMs()) return null;
  return {
    slug: current.slug,
    transport: 'http',
    url: current.url,
    headers: { ...openHeaders(deps, current), Authorization: `Bearer ${secrets.accessToken}` },
  };
}

export async function stepConnectorEndpoints(
  deps: McpConnectorDeps,
  teamId: string,
  grant: readonly string[],
): Promise<Pick<MachineTokenResponse, 'mcpConnectors' | 'withheldMcp'>> {
  const granted = new Set(grant.map((slug) => slug.toLowerCase()));
  if (granted.size === 0) return {};
  const rows = deps.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.transport, 'http')))
    .all()
    .filter((row) => granted.has(row.slug));
  const mcpConnectors: McpConnectorEndpoint[] = [];
  const withheldMcp: string[] = [];
  for (const row of rows) {
    const endpoint = await deliverableConnector(deps, teamId, row).catch(() => null);
    if (endpoint === null) withheldMcp.push(row.slug);
    else mcpConnectors.push(endpoint);
  }
  return {
    ...(mcpConnectors.length > 0 ? { mcpConnectors } : {}),
    ...(withheldMcp.length > 0 ? { withheldMcp } : {}),
  };
}

export async function connectorEndpointBySlug(
  deps: McpConnectorDeps,
  teamId: string,
  slug: string,
): Promise<McpConnectorEndpoint | null> {
  const row = deps.db
    .select()
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.slug, slug)))
    .get();
  return row === undefined ? null : deliverableConnector(deps, teamId, row);
}

export function stdioMcpServerSpecs(
  deps: Pick<McpConnectorDeps, 'db' | 'box'>,
  teamId: string,
  machineId?: string,
): Array<{ slug: string; command: string; args: string[]; env: Record<string, string> }> {
  const specs: Array<{
    slug: string;
    command: string;
    args: string[];
    env: Record<string, string>;
  }> = [];
  for (const row of connectorRows(deps.db, teamId)) {
    if (
      !row.enabled ||
      row.transport !== 'stdio' ||
      row.status === 'revoked' ||
      typeof row.command !== 'string' ||
      row.command.trim() === ''
    ) {
      continue;
    }
    if (machineId !== undefined) {
      if (
        Array.isArray(row.machineIds) &&
        row.machineIds.length > 0 &&
        !row.machineIds.includes(machineId)
      ) {
        continue;
      }
      if (row.machineAvailability?.[machineId]?.available === false) {
        continue;
      }
    }
    try {
      const env =
        row.valuesCipher === null
          ? {}
          : (JSON.parse(deps.box.open(row.valuesCipher)) as Record<string, string>);
      const command = row.command;
      const args = Array.isArray(row.args) ? row.args : [];
      // Defensive validation at the point of delivery (defense in depth).
      const safe = assertSafeStdioCommand(command, args);
      specs.push({
        slug: row.slug,
        command: safe.command,
        args: safe.args,
        env,
      });
    } catch {}
  }
  return specs;
}

async function callConnectorToolOnce(
  deps: McpConnectorDeps,
  endpoint: McpConnectorEndpoint,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const timeout = deps.checkTimeoutMs ?? TOOL_CALL_TIMEOUT_MS;
  const deadline = signal ?? AbortSignal.timeout(timeout);
  const client = new Client({ name: BRAND.cliCommandName, version: '0.1.0' });
  const brokerFetch = brokerConnectorFetch(deps);
  const transport = new StreamableHTTPClientTransport(new URL(endpoint.url), {
    requestInit: { headers: endpoint.headers },
    fetch: (input, init) =>
      brokerFetch(input, {
        ...init,
        signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
      }),
  });
  try {
    await client.connect(transport, { timeout });
    const result = await client.request(
      { method: 'tools/call', params: { name, arguments: args } },
      { signal: deadline, timeout },
    );
    const text = (result.content ?? [])
      .map((part) => (part.type === 'text' ? part.text : ''))
      .filter((part) => part !== '')
      .join('\n');
    if (result.isError === true)
      throw new HttpError(502, text === '' ? 'connector tool failed' : text);
    if (text !== '') return text;
    return result.structuredContent === undefined
      ? 'connector tool answered without content'
      : JSON.stringify(result.structuredContent);
  } finally {
    await client.close().catch(() => {});
  }
}

export async function callConnectorTool(
  deps: McpConnectorDeps,
  endpoint: McpConnectorEndpoint,
  name: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
  replay?: { teamId: string; slug: string },
): Promise<string> {
  const row =
    replay === undefined
      ? undefined
      : deps.db
          .select()
          .from(mcpConnector)
          .where(and(eq(mcpConnector.teamId, replay.teamId), eq(mcpConnector.slug, replay.slug)))
          .get();
  const usedGeneration = row?.tokenGeneration;
  try {
    return await callConnectorToolOnce(deps, endpoint, name, args, signal);
  } catch (err) {
    const isUnauthorized =
      err instanceof UnauthorizedError || (err instanceof SdkHttpError && err.status === 401);
    if (!isUnauthorized || replay === undefined || row === undefined || row.authKind !== 'oauth') {
      throw err;
    }
    await refreshMcpConnectorToken(deps, replay.teamId, row.id, {
      expectedGeneration: usedGeneration,
    });
    const freshEndpoint = await connectorEndpointBySlug(deps, replay.teamId, replay.slug);
    if (freshEndpoint === null) throw err;
    return await callConnectorToolOnce(deps, freshEndpoint, name, args, signal);
  }
}

export interface McpConnectorHostDeps {
  db: Db;
  box: SecretBox;
  mcpConfigPath?: string;
  mcpFetch?: typeof fetch;
  mcpOAuthState?: McpOAuthState;
  githubFetch?: FetchLike | undefined;
  oauthClient?: OAuthClientConfig | null | undefined;
  dnsLookupFn?: DnsLookupFn;
}

export function mcpConnectorDepsOf(deps: McpConnectorHostDeps): McpConnectorDeps {
  return {
    db: deps.db,
    box: deps.box,
    mcpConfigPath: deps.mcpConfigPath ?? defaultMcpConfigPath(),
    fetch: deps.mcpFetch ?? publicOAuthFetch,
    oauthFetch: deps.mcpFetch ?? publicOAuthFetch,
    oauthState: deps.mcpOAuthState ?? newMcpOAuthState(),
    ...(deps.githubFetch !== undefined ? { githubFetch: deps.githubFetch } : {}),
    ...(deps.oauthClient !== undefined ? { oauthClient: deps.oauthClient } : {}),
    ...(deps.dnsLookupFn !== undefined ? { dnsLookupFn: deps.dnsLookupFn } : {}),
  };
}

export const CONNECTOR_TOOL_HYDRATE_BOUND_MS = 5_000;
const CONNECTOR_TOOL_HYDRATE_CONCURRENCY = 4;
const CONNECTOR_TOOL_HYDRATE_ERROR_COOLDOWN_MS = 60_000;

interface HydrateState {
  inFlight: Map<string, Promise<void>>;
  failedAt: Map<string, number>;
  active: number;
  waiters: (() => void)[];
}

const hydrateStateByDb = new WeakMap<Db, HydrateState>();

function hydrateStateOf(db: Db): HydrateState {
  let state = hydrateStateByDb.get(db);
  if (state === undefined) {
    state = { inFlight: new Map(), failedAt: new Map(), active: 0, waiters: [] };
    hydrateStateByDb.set(db, state);
  }
  return state;
}

async function acquireHydrateSlot(state: HydrateState): Promise<void> {
  if (state.active < CONNECTOR_TOOL_HYDRATE_CONCURRENCY) {
    state.active += 1;
    return;
  }
  await new Promise<void>((resolve) => {
    state.waiters.push(resolve);
  });
}

function releaseHydrateSlot(state: HydrateState): void {
  const next = state.waiters.shift();
  if (next !== undefined) {
    next();
    return;
  }
  state.active = Math.max(0, state.active - 1);
}

export interface HydrateMissingConnectorToolsOptions {
  teamId?: string;
  connectorId?: string;
  boundMs?: number;
}

export async function hydrateMissingConnectorTools(
  deps: McpConnectorDeps,
  options: HydrateMissingConnectorToolsOptions = {},
): Promise<void> {
  const rows = deps.db
    .select({
      id: mcpConnector.id,
      teamId: mcpConnector.teamId,
      updatedAt: mcpConnector.updatedAt,
      authRevision: mcpConnector.authRevision,
      tokenGeneration: mcpConnector.tokenGeneration,
    })
    .from(mcpConnector)
    .where(
      and(
        eq(mcpConnector.transport, 'http'),
        isNotNull(mcpConnector.url),
        eq(mcpConnector.status, 'connected'),
        isNull(mcpConnector.toolsJson),
        ...(options.teamId === undefined ? [] : [eq(mcpConnector.teamId, options.teamId)]),
        ...(options.connectorId === undefined ? [] : [eq(mcpConnector.id, options.connectorId)]),
      ),
    )
    .orderBy(asc(mcpConnector.slug))
    .all();
  if (rows.length === 0) return;

  const state = hydrateStateOf(deps.db);
  const now = nowMs();
  const tasks: Promise<void>[] = [];
  for (const row of rows) {
    const existing = state.inFlight.get(row.id);
    if (existing !== undefined) {
      tasks.push(existing);
      continue;
    }
    const lastFailure = state.failedAt.get(row.id);
    if (lastFailure !== undefined && now - lastFailure < CONNECTOR_TOOL_HYDRATE_ERROR_COOLDOWN_MS) {
      continue;
    }
    const run = (async () => {
      await acquireHydrateSlot(state);
      try {
        await checkMcpConnector(deps, row.teamId, row.id);
        const after = deps.db
          .select({
            status: mcpConnector.status,
            toolsJson: mcpConnector.toolsJson,
            updatedAt: mcpConnector.updatedAt,
            authRevision: mcpConnector.authRevision,
            tokenGeneration: mcpConnector.tokenGeneration,
          })
          .from(mcpConnector)
          .where(eq(mcpConnector.id, row.id))
          .get();
        const unchangedWithoutTools =
          after !== undefined &&
          after.status === 'connected' &&
          after.toolsJson === null &&
          after.updatedAt === row.updatedAt &&
          after.authRevision === row.authRevision &&
          after.tokenGeneration === row.tokenGeneration;
        if (unchangedWithoutTools) state.failedAt.set(row.id, nowMs());
        else state.failedAt.delete(row.id);
      } catch {
        state.failedAt.set(row.id, nowMs());
      } finally {
        releaseHydrateSlot(state);
        state.inFlight.delete(row.id);
      }
    })();
    state.inFlight.set(row.id, run);
    tasks.push(run);
  }
  if (tasks.length === 0) return;

  const all = Promise.all(tasks).then(() => undefined);
  if (options.boundMs === undefined) {
    await all;
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, options.boundMs);
    timer.unref?.();
  });
  try {
    await Promise.race([all, bound]);
  } finally {
    clearTimeout(timer);
  }
}

export function refreshMcpConnectorToken(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
  options?: { expectedGeneration?: number },
): Promise<void> {
  const running = deps.oauthState.refreshes.get(id);
  if (running) return running;
  const run = runRefresh(deps, teamId, id, options?.expectedGeneration).finally(() =>
    deps.oauthState.refreshes.delete(id),
  );
  deps.oauthState.refreshes.set(id, run);
  return run;
}

async function runRefresh(
  deps: McpConnectorDeps,
  teamId: string,
  id: string,
  expectedGeneration?: number,
): Promise<void> {
  const initial = deps.db.transaction(
    (tx) => {
      const current = tx
        .select()
        .from(mcpConnector)
        .where(and(eq(mcpConnector.id, id), eq(mcpConnector.teamId, teamId)))
        .get();
      if (current === undefined) throw notFound(`mcp connector ${id}`);
      if (expectedGeneration !== undefined && current.tokenGeneration !== expectedGeneration) {
        return { row: current, alreadyAdvanced: true };
      }
      return { row: current, alreadyAdvanced: false };
    },
    { behavior: 'immediate' },
  );
  if (initial.alreadyAdvanced) return;
  const row = initial.row;
  if (row.authKind === 'github-app') return;
  const secrets = openOAuth(deps, row);
  const meta = row.oauthMeta;
  if (row.authKind !== 'oauth' || secrets === null || meta === null) return;
  const unchanged = and(
    eq(mcpConnector.id, row.id),
    eq(mcpConnector.authRevision, row.authRevision),
    eq(mcpConnector.tokenGeneration, row.tokenGeneration),
  );
  if (secrets.refreshToken === null) {
    deps.db.transaction(
      (tx) => {
        tx.update(mcpConnector)
          .set({ status: 'needs_auth', statusReason: 'expired', toolCount: null })
          .where(unchanged)
          .run();
      },
      { behavior: 'immediate' },
    );
    return;
  }
  let tokens: OAuthTokens;
  try {
    tokens = await refreshAuthorization(meta.authorizationServerUrl, {
      metadata: {
        issuer: meta.issuer,
        authorization_endpoint: meta.authorizationEndpoint,
        token_endpoint: meta.tokenEndpoint,
        response_types_supported: ['code'],
        token_endpoint_auth_methods_supported: meta.tokenAuthMethods,
      },
      clientInformation: secrets.client,
      refreshToken: secrets.refreshToken,
      resource: new URL(meta.resource),
      fetchFn: guardedOAuthFetch(deps),
    });
  } catch (err) {
    const rejected =
      err instanceof OAuthError && (err.code === 'invalid_grant' || err.code === 'invalid_client');
    if (err instanceof OAuthError && err.code === 'invalid_client')
      forgetClient(deps, registrationKey(meta.issuer, meta.redirectUri), secrets.client.client_id);
    deps.db.transaction(
      (tx) => {
        tx.update(mcpConnector)
          .set(
            rejected
              ? { status: 'needs_auth', statusReason: 'refresh_rejected', toolCount: null }
              : { status: 'error', statusReason: 'refresh_failed', toolCount: null },
          )
          .where(unchanged)
          .run();
      },
      { behavior: 'immediate' },
    );
    return;
  }
  const sealed = sealOAuth(deps, secrets.client, tokens, secrets.refreshToken);
  deps.db.transaction(
    (tx) => {
      const current = tx.select().from(mcpConnector).where(unchanged).get();
      if (current === undefined) return;
      const recoverRefreshFailure =
        current.status === 'error' && current.statusReason === 'refresh_failed';
      const cachedTools =
        !recoverRefreshFailure || current.toolsJson === null
          ? null
          : cachedConnectorToolsSchema.safeParse(current.toolsJson);
      const restoredToolCount = cachedTools?.success ? cachedTools.data.length : null;
      tx.update(mcpConnector)
        .set({
          oauthCipher: sealed,
          tokenGeneration: current.tokenGeneration + 1,
          ...(recoverRefreshFailure
            ? { status: 'connected', statusReason: null, toolCount: restoredToolCount }
            : {}),
        })
        .where(unchanged)
        .run();
    },
    { behavior: 'immediate' },
  );
}

async function probePasteHttpTarget(
  target: ParsedMcpServer,
  opts: PasteProbeOptions,
): Promise<PasteProbeResult> {
  const timeoutMs = opts.timeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS;
  if (target.url === undefined) {
    return { status: 'error', statusReason: 'invalid_url', message: 'Missing MCP server URL' };
  }
  const { result, httpStatus, message } = await probeHttpMcp(
    opts.fetchImpl ?? globalThis.fetch,
    target.url,
    target.headers ?? {},
    timeoutMs,
  );
  if (result.status === 'connected') {
    const tools = result.tools ?? [];
    return {
      status: 'connected',
      toolCount: tools.length,
      tools,
      message: `Connected (${tools.length} tools)`,
    };
  }
  if (result.statusReason === 'timeout') {
    return {
      status: 'error',
      statusReason: 'timeout',
      message: `MCP handshake timed out after ${timeoutMs}ms`,
    };
  }
  if (result.status === 'needs_auth') {
    return {
      status: 'needs_reauth',
      httpStatus: httpStatus === 403 ? 403 : 401,
      message:
        httpStatus === 403
          ? 'Access forbidden — check API key or permissions (HTTP 403)'
          : 'Authentication required (HTTP 401)',
    };
  }
  if (httpStatus !== undefined) {
    return {
      status: 'error',
      statusReason: `http_${httpStatus}`,
      message: `Upstream MCP server returned HTTP ${httpStatus}`,
    };
  }
  return {
    status: 'error',
    statusReason: 'unreachable',
    message: message ?? 'Unable to reach MCP server',
  };
}

export async function probeStdioTarget(
  target: ParsedMcpServer,
  opts: PasteProbeOptions,
): Promise<PasteProbeResult> {
  const safe = assertSafeStdioCommand(target.command ?? '', target.args ?? []);
  const timeoutMs = opts.timeoutMs ?? MCP_PASTE_PROBE_TIMEOUT_MS;
  const killTree = opts.killProcessTreeFn ?? defaultKillProcessTree;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const transport = new DetachedStdioTransport({
    command: safe.command,
    args: safe.args,
    ...(target.env ? { env: target.env } : {}),
  });
  let spawnedPid: number | null = null;
  let killed = false;
  const killSpawned = () => {
    const pid = spawnedPid ?? transport.pid;
    if (!killed && pid !== null) {
      killed = true;
      killTree(pid);
    }
  };
  const origStart = transport.start.bind(transport);
  transport.start = async () => {
    await origStart();
    spawnedPid = transport.pid;
    if (controller.signal.aborted) {
      killSpawned();
    }
  };
  controller.signal.addEventListener('abort', killSpawned, { once: true });
  const client = new Client({ name: 'cairn-paste-probe', version: '0.1.0' });

  try {
    await client.connect(transport, { signal: controller.signal });
    const tools = await listAllTools(client, { signal: controller.signal });
    return {
      status: 'connected',
      toolCount: tools.length,
      tools,
      message: `Connected (${tools.length} tools)`,
    };
  } catch (err) {
    if (controller.signal.aborted) {
      return {
        status: 'error',
        statusReason: 'timeout',
        message: `MCP stdio handshake timed out after ${timeoutMs}ms`,
      };
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (err instanceof ProtocolError) {
      return {
        status: 'error',
        statusReason: 'rpc_error',
        message: msg,
      };
    }
    if (msg.includes('Connection closed')) {
      return {
        status: 'error',
        statusReason: 'exited',
        message: `MCP stdio process exited before handshake completed: ${msg}`,
      };
    }
    return {
      status: 'error',
      statusReason: 'spawn_error',
      message: `Failed to start "${safe.command}": ${msg}`,
    };
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', killSpawned);
    killSpawned();
    await client.close().catch(() => {});
  }
}

export async function probeMcpPasteTarget(
  target: ParsedMcpServer,
  opts: PasteProbeOptions = {},
): Promise<PasteProbeResult> {
  if (target.kind === 'http') {
    return probePasteHttpTarget(target, opts);
  }
  return probeStdioTarget(target, opts);
}

export interface ParseAndProbeMcpPasteResult {
  parsed: ParsedMcpPasteResult;
  probe: PasteProbeResult | null;
  secretValues: Record<string, string>;
}

function substituteSecretPlaceholders(
  raw: string,
  secrets: Readonly<Record<string, string>>,
): string {
  return raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (m, a, b) => {
    const key = (a ?? b) as string;
    const val = secrets[key];
    return typeof val === 'string' && val !== '' ? val : m;
  });
}

function hydrateTargetForProbe(
  target: ParsedMcpServer,
  secrets?: Readonly<Record<string, string>>,
): ParsedMcpServer {
  if (!secrets || Object.keys(secrets).length === 0) return target;
  const nextHeaders = target.headers
    ? Object.fromEntries(
        Object.entries(target.headers).map(([k, v]) => [
          k,
          substituteSecretPlaceholders(v, secrets),
        ]),
      )
    : undefined;
  const nextEnv = target.env
    ? Object.fromEntries(
        Object.entries(target.env).map(([k, v]) => [k, substituteSecretPlaceholders(v, secrets)]),
      )
    : undefined;
  return {
    ...target,
    ...(nextHeaders !== undefined ? { headers: nextHeaders } : {}),
    ...(nextEnv !== undefined ? { env: nextEnv } : {}),
  };
}

export async function parseAndProbeMcpPaste(
  rawInput: string,
  opts: {
    probe?: boolean;
    secrets?: Readonly<Record<string, string>>;
    probeOptions?: PasteProbeOptions;
  } = {},
): Promise<ParseAndProbeMcpPasteResult> {
  const { parsed, secretValues } = parseMcpPasteWithSecretValues(rawInput);
  registerSecretValues([...Object.values(secretValues), ...Object.values(opts.secrets ?? {})]);
  const secrets = { ...secretValues, ...(opts.secrets ?? {}) };
  if (opts.probe !== true) {
    return { parsed, probe: null, secretValues };
  }
  const hydrated = hydrateTargetForProbe(parsed.primary, secrets);
  const probe = await probeMcpPasteTarget(hydrated, opts.probeOptions);
  return { parsed, probe, secretValues };
}
