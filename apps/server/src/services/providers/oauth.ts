import { randomBytes } from 'node:crypto';
import {
  CAIRN_HEADERS,
  GITHUB_CONNECTION_OAUTH,
  MCP_OAUTH_RELAY_CALLBACK_PATH,
  type McpOAuthRelayResult,
  type McpOAuthRelayStartResponse,
  type McpOAuthRelayStatusResponse,
  registerSecretValue,
  type SecretBox,
  type StartMcpConnectorOAuthBody,
} from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { conflict, HttpError, notFound } from '../../lib/errors.js';
import {
  exchangeOAuthCode,
  type FetchLike,
  githubUserIdentity,
  type OAuthTokenExchange,
} from '../../lib/github.js';
import { onGithubOauthBase } from '../../lib/github-oauth-base.js';
import { newRecordId } from '../../lib/ids.js';
import type { OAuthClientConfig } from '../../lib/oauth-client.js';
import { upsertGithubConnection } from '../integrations/github-connection.js';
import {
  completeMcpConnectorOAuth,
  type McpConnectorDeps,
  McpOAuthError,
  type McpOAuthPending,
  prepareMcpConnectorOAuth,
} from '../integrations/mcp-servers.js';

export const OAUTH_STATE_TTL_MS = 30 * 60 * 1000;
export const MCP_OAUTH_RELAY_TTL_MS = 10 * 60 * 1000;
const MCP_OAUTH_RELAY_FLOW_LIMIT = 16;
const MCP_OAUTH_RELAY_REPLAY_TIMEOUT_MS = 10_000;

export interface McpOAuthRelayFlow {
  flowId: string;
  teamId: string;
  callerKey: string;
  state: string;
  loopbackCallbackUrl: string;
  port: number;
  path: string;
  authorizationUrl: string;
  expiresAt: number;
  completed: boolean;
  result: McpOAuthRelayResult | null;
}

export type OAuthStateKind = 'github-connection' | 'mcp-connector';

export type OAuthStateEntry =
  | {
      kind: 'github-connection';
      teamId: string;
      origin: string;
      createdAt: number;
    }
  | {
      kind: 'mcp-connector';
      teamId: string;
      origin: string;
      createdAt: number;
      pending: McpOAuthPending;
    };

export type { OAuthClientConfig } from '../../lib/oauth-client.js';

export interface OAuthDeps {
  db: Db;
  box: SecretBox;
  states: Map<string, OAuthStateEntry>;
  relayFlows?: Map<string, McpOAuthRelayFlow>;
  relayLoopback?: { listenHost?: string; listenPort?: number } | undefined;
  oauthRelayFetch?: typeof fetch | undefined;
  fetch: FetchLike;
  client: OAuthClientConfig | null;
  mcp: McpConnectorDeps;
}

export class OAuthFlowError extends Error {
  constructor(
    readonly reason:
      | 'unknown-family'
      | 'not-configured'
      | 'bad-state'
      | 'exchange-failed'
      | 'conflict',
    message: string,
    readonly origin?: string,
    readonly kind?: OAuthStateKind,
    readonly teamId?: string,
  ) {
    super(message);
    this.name = 'OAuthFlowError';
  }
}

function sweep(states: Map<string, OAuthStateEntry>): void {
  const now = Date.now();
  for (const [state, entry] of states) {
    if (now - entry.createdAt > OAUTH_STATE_TTL_MS) states.delete(state);
  }
}

function notConfigured(): OAuthFlowError {
  return new OAuthFlowError(
    'not-configured',
    'oauth client not configured (set CAIRN_GITHUB_OAUTH_CLIENT_ID/CAIRN_GITHUB_OAUTH_CLIENT_SECRET)',
  );
}

function issueAuthorize(
  deps: OAuthDeps,
  client: OAuthClientConfig,
  entry: OAuthStateEntry,
  target: { authorizeUrl: string; scope: string },
): { authorizationUrl: string } {
  sweep(deps.states);
  const state = newRecordId(32);
  deps.states.set(state, entry);
  const url = new URL(onGithubOauthBase(target.authorizeUrl));
  url.searchParams.set('client_id', client.clientId);
  url.searchParams.set('redirect_uri', `${entry.origin}/api/oauth/callback`);
  url.searchParams.set('scope', target.scope);
  url.searchParams.set('state', state);
  return { authorizationUrl: url.toString() };
}

export function startGithubConnectionAuthorize(
  deps: OAuthDeps,
  input: { teamId: string; origin: string },
): { authorizationUrl: string } {
  if (!deps.client) throw notConfigured();
  return issueAuthorize(
    deps,
    deps.client,
    {
      kind: 'github-connection',
      teamId: input.teamId,
      origin: input.origin,
      createdAt: Date.now(),
    },
    GITHUB_CONNECTION_OAUTH,
  );
}

export async function startMcpConnectorAuthorize(
  deps: OAuthDeps,
  input: { teamId: string; origin: string; body: StartMcpConnectorOAuthBody },
): Promise<{ authorizationUrl: string }> {
  sweep(deps.states);
  const state = newRecordId(32);
  const { authorizationUrl, pending } = await prepareMcpConnectorOAuth(deps.mcp, input.teamId, {
    body: input.body,
    origin: input.origin,
    state,
  });
  deps.states.set(state, {
    kind: 'mcp-connector',
    teamId: input.teamId,
    origin: input.origin,
    createdAt: Date.now(),
    pending,
  });
  return { authorizationUrl };
}

function consumeState(deps: OAuthDeps, state: string): OAuthStateEntry {
  const entry = deps.states.get(state);
  if (!entry) throw new OAuthFlowError('bad-state', `oauth state ${state} not found`);
  deps.states.delete(state);
  if (Date.now() - entry.createdAt > OAUTH_STATE_TTL_MS) {
    throw new OAuthFlowError(
      'bad-state',
      `oauth state ${state} expired`,
      entry.origin,
      entry.kind,
      entry.teamId,
    );
  }
  return entry;
}

export interface OAuthReturnRef {
  origin: string;
  kind: OAuthStateKind;
  teamId: string;
}

export function abortOAuthCallback(deps: OAuthDeps, state: string): OAuthReturnRef {
  const entry = consumeState(deps, state);
  return { origin: entry.origin, kind: entry.kind, teamId: entry.teamId };
}

async function exchangeToken(
  deps: OAuthDeps,
  client: OAuthClientConfig,
  tokenUrl: string,
  entry: OAuthReturnRef,
  code: string,
): Promise<OAuthTokenExchange> {
  try {
    return await exchangeOAuthCode(deps.fetch, {
      tokenUrl: onGithubOauthBase(tokenUrl),
      clientId: client.clientId,
      clientSecret: client.clientSecret,
      code,
      redirectUri: `${entry.origin}/api/oauth/callback`,
    });
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    throw new OAuthFlowError('exchange-failed', why, entry.origin, entry.kind, entry.teamId);
  }
}

export type OAuthCallbackOutcome =
  | { kind: 'github-connection'; origin: string; teamId: string }
  | { kind: 'mcp-connector'; origin: string; teamId: string; connectorId: string };

export async function completeOAuthCallback(
  deps: OAuthDeps,
  input: { code: string; state: string; iss?: string; createdBy: string },
): Promise<OAuthCallbackOutcome> {
  const entry = consumeState(deps, input.state);
  if (entry.kind === 'mcp-connector') {
    try {
      const connectorId = await completeMcpConnectorOAuth(deps.mcp, entry.teamId, entry.pending, {
        code: input.code,
        iss: input.iss,
      });
      return { kind: 'mcp-connector', origin: entry.origin, teamId: entry.teamId, connectorId };
    } catch (err) {
      if (!(err instanceof McpOAuthError)) throw err;
      throw new OAuthFlowError(
        err.reason === 'conflict' ? 'conflict' : 'exchange-failed',
        err.message,
        entry.origin,
        entry.kind,
        entry.teamId,
      );
    }
  }
  if (!deps.client) {
    throw new OAuthFlowError(
      'exchange-failed',
      'oauth client missing',
      entry.origin,
      entry.kind,
      entry.teamId,
    );
  }
  if (entry.kind === 'github-connection') {
    const tokens = await exchangeToken(
      deps,
      deps.client,
      GITHUB_CONNECTION_OAUTH.tokenUrl,
      entry,
      input.code,
    );
    const { accessToken, scope } = tokens;
    let identity: Awaited<ReturnType<typeof githubUserIdentity>>;
    try {
      identity = await githubUserIdentity(deps.fetch, accessToken);
    } catch (err) {
      const why = err instanceof Error ? err.message : String(err);
      throw new OAuthFlowError(
        'exchange-failed',
        `github user login fetch failed: ${why}`,
        entry.origin,
        entry.kind,
        entry.teamId,
      );
    }
    upsertGithubConnection(
      { db: deps.db, box: deps.box },
      {
        teamId: entry.teamId,
        login: identity.login,
        githubUserId: identity.id,
        githubName: identity.name,
        accessToken,
        scope,
        refreshToken: tokens.refreshToken,
        accessTokenExpiresAt:
          tokens.expiresInSeconds === null ? null : Date.now() + tokens.expiresInSeconds * 1000,
      },
    );
    return { kind: 'github-connection', origin: entry.origin, teamId: entry.teamId };
  }
  throw new OAuthFlowError('bad-state', 'unsupported oauth state kind');
}

function sweepRelayFlows(
  flows: Map<string, McpOAuthRelayFlow>,
  states: Map<string, OAuthStateEntry>,
  now = Date.now(),
): void {
  for (const [id, flow] of flows) {
    if (flow.expiresAt > now) continue;
    flows.delete(id);
    if (!flow.completed) states.delete(flow.state);
  }
}

function relayLoopbackTarget(deps: OAuthDeps): { origin: string; port: number } {
  const port = deps.relayLoopback?.listenPort;
  const resolvedPort =
    port !== undefined && port > 0 ? port : deps.oauthRelayFetch !== undefined ? 8787 : 0;
  if (resolvedPort <= 0) {
    throw new HttpError(503, 'server loopback callback listener is unavailable');
  }
  const host = deps.relayLoopback?.listenHost === '::1' ? '[::1]' : '127.0.0.1';
  return { origin: `http://${host}:${resolvedPort}`, port: resolvedPort };
}

function ownedRelayFlow(
  deps: OAuthDeps,
  teamId: string,
  callerKey: string,
  flowId: string,
): McpOAuthRelayFlow {
  const flows = deps.relayFlows;
  if (flows === undefined) throw notFound('oauth relay flow');
  sweepRelayFlows(flows, deps.states);
  const flow = flows.get(flowId);
  if (flow === undefined || flow.teamId !== teamId || flow.callerKey !== callerKey) {
    throw notFound('oauth relay flow');
  }
  return flow;
}

export async function startMcpOAuthRelay(
  deps: OAuthDeps,
  input: { teamId: string; callerKey: string; body: StartMcpConnectorOAuthBody },
): Promise<McpOAuthRelayStartResponse> {
  const flows = deps.relayFlows;
  if (flows === undefined) throw new HttpError(503, 'oauth relay unavailable');
  const now = Date.now();
  sweepRelayFlows(flows, deps.states, now);
  for (const [id, oldest] of flows) {
    if (flows.size < MCP_OAUTH_RELAY_FLOW_LIMIT) break;
    flows.delete(id);
    if (!oldest.completed) deps.states.delete(oldest.state);
  }
  const { origin, port } = relayLoopbackTarget(deps);
  const { authorizationUrl } = await startMcpConnectorAuthorize(deps, {
    teamId: input.teamId,
    origin,
    body: input.body,
  });
  const state = new URL(authorizationUrl).searchParams.get('state') ?? '';
  if (state === '') throw new Error('missing state on prepared mcp oauth url');
  const flowId = randomBytes(16).toString('hex');
  const expiresAt = now + MCP_OAUTH_RELAY_TTL_MS;
  const flow: McpOAuthRelayFlow = {
    flowId,
    teamId: input.teamId,
    callerKey: input.callerKey,
    state,
    loopbackCallbackUrl: `${origin}${MCP_OAUTH_RELAY_CALLBACK_PATH}`,
    port,
    path: MCP_OAUTH_RELAY_CALLBACK_PATH,
    authorizationUrl,
    expiresAt,
    completed: false,
    result: null,
  };
  flows.set(flowId, flow);
  return {
    flowId,
    expiresAt,
    authorizationUrl,
    callback: { port, path: MCP_OAUTH_RELAY_CALLBACK_PATH, state },
  };
}

export function getMcpOAuthRelayStatus(
  deps: OAuthDeps,
  input: { teamId: string; callerKey: string; flowId: string },
): McpOAuthRelayStatusResponse {
  const flow = ownedRelayFlow(deps, input.teamId, input.callerKey, input.flowId);
  return {
    flowId: flow.flowId,
    expiresAt: flow.expiresAt,
    authorizationUrl: flow.authorizationUrl,
    callback: { port: flow.port, path: flow.path, state: flow.state },
    completed: flow.completed,
    result: flow.result,
  };
}

export async function completeMcpOAuthRelay(
  deps: OAuthDeps,
  input: { teamId: string; callerKey: string; flowId: string; query: string },
): Promise<McpOAuthRelayResult> {
  const flow = ownedRelayFlow(deps, input.teamId, input.callerKey, input.flowId);
  if (flow.completed) throw conflict('oauth relay flow already used');
  const rawQuery = input.query.trim();
  const qIndex = rawQuery.indexOf('?');
  const schemeBeforeQuery = rawQuery.slice(0, qIndex >= 0 ? qIndex : rawQuery.length);
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawQuery) || schemeBeforeQuery.includes('://')) {
    throw new HttpError(400, 'callback query must not be a full URL');
  }
  const params = new URLSearchParams(rawQuery.startsWith('?') ? rawQuery.slice(1) : rawQuery);
  const state = params.get('state');
  if (state === null || state === '' || state !== flow.state) {
    throw new HttpError(400, 'oauth relay state mismatch');
  }
  flow.completed = true;
  for (const key of ['code', 'id_token', 'access_token']) {
    const val = params.get(key);
    if (val !== null && val !== '') registerSecretValue(val);
  }
  const target = new URL(flow.loopbackCallbackUrl);
  target.search = params.toString();
  target.hash = '';
  const replayFetch = deps.oauthRelayFetch ?? globalThis.fetch;
  let response: Response;
  try {
    response = await replayFetch(target.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(MCP_OAUTH_RELAY_REPLAY_TIMEOUT_MS),
    });
  } catch {
    flow.result = { status: 'error', reason: 'replay_failed' };
    return flow.result;
  }
  await response.body?.cancel().catch(() => {});
  const headerStatus = response.headers.get(CAIRN_HEADERS.oauthStatus);
  if (headerStatus === 'connected') {
    const connectorId = response.headers.get(CAIRN_HEADERS.oauthConnector);
    if (connectorId !== null && connectorId !== '') {
      flow.result = { status: 'connected', connectorId };
      return flow.result;
    }
  } else if (headerStatus === 'error') {
    const reason = response.headers.get(CAIRN_HEADERS.oauthReason);
    flow.result = {
      status: 'error',
      reason: reason !== null && reason !== '' ? reason : 'exchange',
    };
    return flow.result;
  }
  const location = response.headers.get('location');
  const landing = location === null ? null : URL.parse(location, target.origin);
  if (landing !== null && landing.origin === target.origin) {
    const oauthStatus = landing.searchParams.get('oauth');
    const connectorId = landing.searchParams.get('connector');
    const reason = landing.searchParams.get('reason');
    if (oauthStatus === 'connected' && connectorId !== null && connectorId !== '') {
      flow.result = { status: 'connected', connectorId };
      return flow.result;
    }
    if (oauthStatus === 'error') {
      flow.result = { status: 'error', reason: reason ?? 'exchange' };
      return flow.result;
    }
  }
  flow.result = {
    status: 'error',
    reason: response.status >= 400 ? 'replay_failed' : 'unexpected_callback_response',
  };
  return flow.result;
}

export function cancelMcpOAuthRelay(
  deps: OAuthDeps,
  input: { teamId: string; callerKey: string; flowId: string },
): void {
  const flow = ownedRelayFlow(deps, input.teamId, input.callerKey, input.flowId);
  deps.relayFlows?.delete(flow.flowId);
  if (!flow.completed) deps.states.delete(flow.state);
}
