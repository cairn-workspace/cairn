import { lookup as dnsLookup, type LookupAddress, type LookupOptions } from 'node:dns';
import { isIP } from 'node:net';
import {
  builtinMcpConflictKind,
  type MachineOarStdioMcpServer,
  type McpCatalogEntry,
  type McpConnectorAuthKind,
  type McpConnectorMachineAvailability,
  type McpConnectorRecord,
  publicOrigin,
  publicUrl,
  registerSecretValues,
  type SecretBox,
} from '@cairn/shared';
import { envProxyPlan } from '@cairn/shared/env-proxy';
import { isFakeIpAddress, isPrivateAddress } from '@cairn/shared/private-address';
import type { OAuthClientInformationFull, OAuthTokens } from '@modelcontextprotocol/client';
import { and, asc, eq, isNull } from 'drizzle-orm';
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import type { Db } from '../db/client.js';
import { machine, mcpConnector } from '../db/schema.js';
import { conflict, HttpError, notFound } from '../lib/errors.js';
import type { FetchLike } from '../lib/github.js';
import { nowMs } from '../lib/ids.js';
import type { OAuthClientConfig } from '../lib/oauth-client.js';
import { readComposioKey } from './composio.js';
import {
  allowedPrivateMcpHosts,
  createBrokerFetch,
  type DnsLookupFn,
  isBlockedHostname,
  isPrivateOrTailnetHost,
  normalizeHost,
  undiciResponseToWebResponse,
} from './connector-url-safety.js';
import { githubAppRegistration } from './github-app-registration.js';
import { connectionToken, readGithubConnectionStatus } from './github-connection.js';
import { assertSafeStdioCommand } from './mcp-paste-shell.js';

export type GithubConnectorTarget =
  { kind: 'new'; slug: string } | { kind: 'reconnect'; connectorId: string; authRevision: number };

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
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new HttpError(400, 'invalid connector url');
  }
  if (url.username !== '' || url.password !== '') {
    throw new HttpError(400, 'connector url must not contain embedded credentials');
  }
  if (url.hash !== '') {
    throw new HttpError(400, 'connector url must not contain a fragment');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new HttpError(
      400,
      'connector url must use https (or http for an allowlisted private host)',
    );
  }
  const host = normalizeHost(url.hostname);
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

export type ConnectorRow = typeof mcpConnector.$inferSelect;

export function connectorRows(db: Db, teamId: string): ConnectorRow[] {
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

export function safeStdioLaunch(
  row: Pick<ConnectorRow, 'transport' | 'command' | 'args'>,
): { command: string; args: string[] } | null {
  if (row.transport !== 'stdio' || typeof row.command !== 'string') return null;
  try {
    return assertSafeStdioCommand(row.command, Array.isArray(row.args) ? row.args : []);
  } catch {
    return null;
  }
}

function launcherRefused(row: ConnectorRow): boolean {
  return row.transport === 'stdio' && row.command !== null && safeStdioLaunch(row) === null;
}

export const MCP_SYNC_GRACE_MS = 5 * 60_000;

function runnerReach(
  deps: Pick<McpConnectorDeps, 'db'>,
  row: ConnectorRow,
  now: number,
): Pick<McpConnectorRecord, 'machineAvailability' | 'status' | 'statusReason'> {
  const reports = row.machineAvailability ?? {};
  const base = { machineAvailability: row.machineAvailability ?? undefined };
  if (row.transport !== 'stdio')
    return { ...base, status: row.status, statusReason: row.statusReason };
  if (launcherRefused(row))
    return { ...base, status: 'error', statusReason: 'launcher_not_allowed' };
  const firstReportAt = Math.min(...Object.values(reports).map((report) => report.checkedAt));
  const waitingSince = Number.isFinite(firstReportAt) ? firstReportAt : row.updatedAt;
  if (now - waitingSince < MCP_SYNC_GRACE_MS)
    return { ...base, status: row.status, statusReason: row.statusReason };
  const unsynced = deps.db
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.teamId, row.teamId), eq(machine.online, true), isNull(machine.retiredAt)))
    .all()
    .filter((runner) => reports[runner.id] === undefined);
  if (unsynced.length === 0) return { ...base, status: row.status, statusReason: row.statusReason };
  return {
    machineAvailability: {
      ...reports,
      ...Object.fromEntries(
        unsynced.map((runner) => [
          runner.id,
          { available: false, reason: 'not_synced', checkedAt: now },
        ]),
      ),
    },
    status: 'error',
    statusReason: row.status === 'error' ? row.statusReason : 'not_synced',
  };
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
    origin: row.origin,
    sourceHarness: row.sourceHarness ?? null,
    sourceMachineId: row.sourceMachineId ?? null,
    ...runnerReach(deps, row, nowMs()),
    headerNames: row.headerNames,
    authKind: row.authKind,
    account: row.authKind === 'github-app' ? githubAccountOf(deps, row.teamId) : null,
    toolCount: row.toolCount,
    iconUrl: row.iconUrl?.startsWith('data:image/') === true ? row.iconUrl : null,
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

export function openHeaders(deps: McpConnectorDeps, row: ConnectorRow): Record<string, string> {
  if (row.authKind === 'composio') {
    const key = readComposioKey(deps, row.teamId);
    return key === null ? {} : { 'x-api-key': key };
  }
  return row.valuesCipher === null
    ? {}
    : (JSON.parse(deps.box.open(row.valuesCipher)) as Record<string, string>);
}

export interface ConnectorTarget {
  url: string;
  headers: Record<string, string>;
}

export function catalogTarget(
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

export function catalogState(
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

export function sealHeaders(deps: McpConnectorDeps, headers: Record<string, string>) {
  registerSecretValues(Object.values(headers));
  return {
    headerNames: Object.keys(headers),
    valuesCipher: Object.keys(headers).length === 0 ? null : deps.box.seal(JSON.stringify(headers)),
  };
}

export function staticAuthKind(headers: Record<string, string>): McpConnectorAuthKind {
  return Object.keys(headers).length === 0 ? 'none' : 'static';
}

export function assertSlugFree(deps: McpConnectorDeps, teamId: string, slug: string): void {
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

export interface OAuthSecrets {
  client: OAuthClientInformationFull;
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number | null;
}

export function openOAuth(deps: McpConnectorDeps, row: ConnectorRow): OAuthSecrets | null {
  return row.oauthCipher === null
    ? null
    : (JSON.parse(deps.box.open(row.oauthCipher)) as OAuthSecrets);
}

export function bearerOf(
  deps: McpConnectorDeps,
  row: ConnectorRow,
): { accessToken: string; expiresAt: number | null } | null {
  return openOAuth(deps, row);
}

export async function githubAppBearer(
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

export function signInBearer(
  deps: McpConnectorDeps,
  row: ConnectorRow,
): Promise<{ accessToken: string; expiresAt: number | null } | null> {
  return row.authKind === 'github-app'
    ? githubAppBearer(deps, row.teamId)
    : Promise.resolve(bearerOf(deps, row));
}

export const signsIn = (row: ConnectorRow) =>
  row.authKind === 'oauth' || row.authKind === 'github-app';

export function sealOAuth(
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

const OAUTH_TIMEOUT_MS = 10_000;

function isDisallowedPublicLookupAddress(
  address: string,
  allowFakeIpWhenProxied: boolean,
): boolean {
  if (isFakeIpAddress(address)) return !allowFakeIpWhenProxied;
  return isPrivateAddress(address);
}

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
    if (
      first === undefined ||
      addresses.some((a) => isDisallowedPublicLookupAddress(a.address, false))
    )
      return callback(new Error(`${hostname} resolves to a non-public address`), []);
    if (options.all) return callback(null, addresses);
    return callback(null, first.address, first.family);
  });
}

async function requirePublicHost(
  hostname: string,
  allowFakeIpWhenProxied: boolean,
  lookupImpl?: (host: string) => Promise<readonly { address: string }[]>,
): Promise<void> {
  const bare = normalizeHost(hostname);
  if (
    isBlockedHostname(bare) ||
    (isIP(bare) !== 0 && isDisallowedPublicLookupAddress(bare, false))
  ) {
    throw new Error(`${bare} resolves to a non-public address`);
  }
  const addresses =
    lookupImpl !== undefined
      ? await lookupImpl(bare)
      : await new Promise<readonly LookupAddress[]>((resolve, reject) =>
          dnsLookup(bare, { all: true }, (err, list) => (err ? reject(err) : resolve(list))),
        );
  if (
    addresses.length === 0 ||
    addresses.some((a) => isDisallowedPublicLookupAddress(a.address, allowFakeIpWhenProxied))
  ) {
    throw new Error(`${bare} resolves to a non-public address`);
  }
}

export function createPublicOAuthFetch(
  env: NodeJS.ProcessEnv,
  dnsLookupImpl?: (host: string) => Promise<readonly { address: string }[]>,
): typeof fetch {
  const { proxy } = envProxyPlan(env);
  const connect = { lookup: publicLookup };
  const dispatcher =
    proxy === null ? new Agent({ connect }) : new EnvHttpProxyAgent({ ...proxy, connect });
  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const targetUrl = input instanceof Request ? new URL(input.url) : new URL(input);
    if (proxy !== null) await requirePublicHost(targetUrl.hostname, true, dnsLookupImpl);
    const res = await undiciFetch(targetUrl, {
      ...(init as Parameters<typeof undiciFetch>[1]),
      dispatcher,
    });
    return undiciResponseToWebResponse(res);
  };
  return fetcher;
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

export function connectorSlugs(db: Db, teamId: string): string[] {
  return db
    .select({ slug: mcpConnector.slug })
    .from(mcpConnector)
    .where(and(eq(mcpConnector.teamId, teamId), eq(mcpConnector.transport, 'http')))
    .all()
    .map((row) => row.slug);
}

export function stdioMcpServerSpecs(
  deps: Pick<McpConnectorDeps, 'db' | 'box'>,
  teamId: string,
  machineId: string | null,
): MachineOarStdioMcpServer[] {
  const specs: MachineOarStdioMcpServer[] = [];
  for (const row of connectorRows(deps.db, teamId)) {
    if (row.status === 'revoked') continue;
    if (machineId !== null && row.machineAvailability?.[machineId]?.available === false) continue;
    const safe = safeStdioLaunch(row);
    if (safe === null) continue;
    if (
      builtinMcpConflictKind({ slug: row.slug, command: safe.command, args: safe.args }) ===
      'desktop_cua'
    )
      continue;
    specs.push({
      slug: row.slug,
      command: safe.command,
      args: safe.args,
      env: openStdioEnv(deps, row),
      ...(row.toolsJson !== null && row.toolsJson.length > 0 ? { tools: row.toolsJson } : {}),
    });
  }
  return specs;
}

export function stdioConnectorStatus(
  availability: Record<string, McpConnectorMachineAvailability> | null,
): Pick<ConnectorRow, 'status' | 'statusReason'> {
  const reports = Object.values(availability ?? {});
  if (reports.length === 0) return { status: 'unchecked', statusReason: null };
  const failed = reports.find((report) => !report.available);
  return failed === undefined
    ? { status: 'connected', statusReason: null }
    : { status: 'error', statusReason: failed.reason ?? 'unavailable' };
}

export interface McpConnectorHostDeps {
  db: Db;
  box: SecretBox;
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
    fetch: deps.mcpFetch ?? publicOAuthFetch,
    oauthFetch: deps.mcpFetch ?? publicOAuthFetch,
    oauthState: deps.mcpOAuthState ?? newMcpOAuthState(),
    ...(deps.githubFetch !== undefined ? { githubFetch: deps.githubFetch } : {}),
    ...(deps.oauthClient !== undefined ? { oauthClient: deps.oauthClient } : {}),
    ...(deps.dnsLookupFn !== undefined ? { dnsLookupFn: deps.dnsLookupFn } : {}),
  };
}
