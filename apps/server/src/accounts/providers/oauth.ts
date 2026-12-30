import {
  GITHUB_CONNECTION_OAUTH,
  type SecretBox,
  type StartMcpConnectorOAuthBody,
} from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { upsertGithubConnection } from '../../integrations/github-connection.js';
import {
  completeMcpConnectorOAuth,
  type McpConnectorDeps,
  McpOAuthError,
  type McpOAuthPending,
  prepareMcpConnectorOAuth,
} from '../../integrations/mcp-servers.js';
import {
  exchangeOAuthCode,
  type FetchLike,
  githubUserIdentity,
  type OAuthTokenExchange,
} from '../../lib/github.js';
import { onGithubOauthBase } from '../../lib/github-oauth-base.js';
import { newRecordId } from '../../lib/ids.js';
import type { OAuthClientConfig } from '../../lib/oauth-client.js';

export const OAUTH_STATE_TTL_MS = 30 * 60 * 1000;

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
