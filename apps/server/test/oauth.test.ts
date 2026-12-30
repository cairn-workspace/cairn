import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  abortOAuthCallback,
  completeOAuthCallback,
  OAUTH_STATE_TTL_MS,
  type OAuthDeps,
  OAuthFlowError,
  type OAuthStateEntry,
  startGithubConnectionAuthorize,
  startMcpConnectorAuthorize,
} from '../src/accounts/providers/oauth.js';
import { githubConnection } from '../src/db/schema.js';
import {
  completeMcpConnectorOAuth,
  McpOAuthError,
  type McpOAuthPending,
  newMcpOAuthState,
  prepareMcpConnectorOAuth,
} from '../src/integrations/mcp-servers.js';
import type { FetchLike } from '../src/lib/github.js';
import { bootServer, req } from './helpers.js';

vi.mock('../src/integrations/mcp-servers.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/integrations/mcp-servers.js')>();
  return {
    ...actual,
    prepareMcpConnectorOAuth: vi.fn(),
    completeMcpConnectorOAuth: vi.fn(),
  };
});

const mockedPrepareMcp = vi.mocked(prepareMcpConnectorOAuth);
const mockedCompleteMcp = vi.mocked(completeMcpConnectorOAuth);

const fakePending: McpOAuthPending = {
  target: { kind: 'reconnect', connectorId: 'conn-linear', authRevision: 1 },
  meta: {
    issuer: 'https://linear.example',
    authorizationEndpoint: 'https://linear.example/auth',
    tokenEndpoint: 'https://linear.example/token',
    authorizationServerUrl: 'https://linear.example',
    tokenAuthMethods: ['none'],
    resource: 'https://linear.example/mcp',
    redirectUri: 'http://localhost/callback',
    scope: 'read',
  },
  expectedIssuer: 'https://linear.example',
  metadata: {
    issuer: 'https://linear.example',
    authorization_endpoint: 'https://linear.example/auth',
    token_endpoint: 'https://linear.example/token',
    response_types_supported: ['code'],
  },
  client: { client_id: 'test-client', redirect_uris: ['http://localhost/callback'] },
  codeVerifier: 'test-verifier',
  issRequired: false,
};

const mcpBody = {
  kind: 'custom',
  slug: 'linear',
  label: 'Linear',
  url: 'https://mcp.linear.app/mcp',
} as const;

function makeDeps(s: ReturnType<typeof bootServer>, overrides: Partial<OAuthDeps> = {}): OAuthDeps {
  return {
    db: s.db,
    box: s.secretBox,
    states: new Map<string, OAuthStateEntry>(),
    fetch: vi.fn<FetchLike>(),
    client: { clientId: 'cid-test', clientSecret: 'cs-test' },
    mcp: {
      db: s.db,
      box: s.secretBox,
      fetch: globalThis.fetch,
      oauthFetch: globalThis.fetch,
      oauthState: newMcpOAuthState(),
    },
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  mockedPrepareMcp.mockReset();
  mockedCompleteMcp.mockReset();
});

test('Copilot OAuth app authorize route is retired (404) in favor of host pi login', async () => {
  const s = bootServer({
    oauthClient: { clientId: 'cid-test', clientSecret: 'cs-test' },
  });
  const res = await req(
    s.app,
    'POST',
    `/api/teams/${s.team.id}/providers/oauth/github-copilot/authorize`,
  );
  expect(res.status).toBe(404);
  s.dispose();
});

test('GET /api/oauth/callback rejects an unregistered state with 400 HTML reason=state', async () => {
  const s = bootServer({
    oauthClient: { clientId: 'cid-test', clientSecret: 'cs-test' },
  });
  const res = await s.app.request('/api/oauth/callback?code=c1&state=bogus', {
    redirect: 'manual',
  });
  expect(res.status).toBe(400);
  expect(res.headers.get('location')).toBeNull();
  expect(res.headers.get('content-type')).toContain('text/html');
  expect(res.headers.get('x-cairn-oauth-status')).toBe('error');
  expect(res.headers.get('x-cairn-oauth-reason')).toBe('state');
  s.dispose();
});

describe('github-connection OAuth flow', () => {
  test('throws not-configured when client is missing', () => {
    const s = bootServer();
    try {
      const deps = makeDeps(s, { client: null });
      expect(() =>
        startGithubConnectionAuthorize(deps, {
          teamId: s.team.id,
          origin: 'http://localhost:8787',
        }),
      ).toThrowError(OAuthFlowError);
    } finally {
      s.dispose();
    }
  });

  test('issues authorize url, sweeps expired states, supports abort, and completes callback with and without expiry', async () => {
    const s = bootServer();
    try {
      const fetchMock = vi.fn<FetchLike>();
      const deps = makeDeps(s, { fetch: fetchMock });
      deps.states.set('stale-state', {
        kind: 'github-connection',
        teamId: s.team.id,
        origin: 'http://localhost:8787',
        createdAt: Date.now() - OAUTH_STATE_TTL_MS - 5_000,
      });

      const { authorizationUrl } = startGithubConnectionAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
      });
      expect(deps.states.has('stale-state')).toBe(false);
      const parsed = new URL(authorizationUrl);
      const state = parsed.searchParams.get('state') ?? '';
      expect(parsed.searchParams.get('client_id')).toBe('cid-test');
      expect(parsed.searchParams.get('redirect_uri')).toBe(
        'http://localhost:8787/api/oauth/callback',
      );

      expect(abortOAuthCallback(deps, state)).toEqual({
        origin: 'http://localhost:8787',
        kind: 'github-connection',
        teamId: s.team.id,
      });
      expect(deps.states.has(state)).toBe(false);

      const auth2 = startGithubConnectionAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
      });
      const state2 = new URL(auth2.authorizationUrl).searchParams.get('state') ?? '';
      fetchMock
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              access_token: 'ghu_tok_1',
              scope: 'repo read:user',
              refresh_token: 'ghr_ref_1',
              expires_in: 3600,
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 42, login: 'octocat', name: 'Octo Cat' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );

      const outcome = await completeOAuthCallback(deps, {
        code: 'code-1',
        state: state2,
        createdBy: 'owner',
      });
      expect(outcome).toEqual({
        kind: 'github-connection',
        origin: 'http://localhost:8787',
        teamId: s.team.id,
      });

      const [conn] = s.db
        .select()
        .from(githubConnection)
        .where(eq(githubConnection.teamId, s.team.id))
        .all();
      expect(conn?.login).toBe('octocat');
      expect(conn?.accessTokenExpiresAt).not.toBeNull();

      const auth3 = startGithubConnectionAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
      });
      const state3 = new URL(auth3.authorizationUrl).searchParams.get('state') ?? '';
      fetchMock
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              access_token: 'ghu_tok_2',
              scope: 'repo',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: 42, login: 'octocat', name: null }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        );

      await completeOAuthCallback(deps, {
        code: 'code-2',
        state: state3,
        createdBy: 'owner',
      });
      const [conn2] = s.db
        .select()
        .from(githubConnection)
        .where(eq(githubConnection.teamId, s.team.id))
        .all();
      expect(conn2?.accessTokenExpiresAt).toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('rejects expired state, missing client, token exchange failure, user lookup failure, and unknown kind', async () => {
    const s = bootServer();
    try {
      const fetchMock = vi.fn<FetchLike>();
      const deps = makeDeps(s, { fetch: fetchMock });

      deps.states.set('expired-1', {
        kind: 'github-connection',
        teamId: s.team.id,
        origin: 'http://localhost:8787',
        createdAt: Date.now() - OAUTH_STATE_TTL_MS - 10,
      });
      await expect(
        completeOAuthCallback(deps, { code: 'c', state: 'expired-1', createdBy: 'owner' }),
      ).rejects.toMatchObject({ reason: 'bad-state' });

      const { authorizationUrl } = startGithubConnectionAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
      });
      const stNoClient = new URL(authorizationUrl).searchParams.get('state') ?? '';
      await expect(
        completeOAuthCallback(makeDeps(s, { states: deps.states, client: null }), {
          code: 'c',
          state: stNoClient,
          createdBy: 'owner',
        }),
      ).rejects.toMatchObject({ reason: 'exchange-failed' });

      const authErrToken = startGithubConnectionAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
      });
      const stErrToken = new URL(authErrToken.authorizationUrl).searchParams.get('state') ?? '';
      fetchMock.mockResolvedValueOnce(new Response('bad gateway', { status: 502 }));
      await expect(
        completeOAuthCallback(deps, { code: 'c', state: stErrToken, createdBy: 'owner' }),
      ).rejects.toMatchObject({ reason: 'exchange-failed' });

      const authErrUser = startGithubConnectionAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
      });
      const stErrUser = new URL(authErrUser.authorizationUrl).searchParams.get('state') ?? '';
      fetchMock
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ access_token: 'ghu_tok_3' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
        )
        .mockResolvedValueOnce(new Response('unauthorized', { status: 401 }));
      await expect(
        completeOAuthCallback(deps, { code: 'c', state: stErrUser, createdBy: 'owner' }),
      ).rejects.toMatchObject({ reason: 'exchange-failed' });

      deps.states.set('bogus-kind', {
        kind: 'unexpected-kind' as 'github-connection',
        teamId: s.team.id,
        origin: 'http://localhost:8787',
        createdAt: Date.now(),
      });
      await expect(
        completeOAuthCallback(deps, { code: 'c', state: 'bogus-kind', createdBy: 'owner' }),
      ).rejects.toMatchObject({ reason: 'bad-state' });
    } finally {
      s.dispose();
    }
  });
});

describe('mcp-connector OAuth flow', () => {
  test('completes mcp-connector callback and maps McpOAuthError conflict vs exchange while rethrowing unexpected errors', async () => {
    const s = bootServer();
    try {
      const deps = makeDeps(s);
      mockedPrepareMcp.mockImplementation(async (_mcp, _teamId, input) => ({
        authorizationUrl: `https://auth.example.test/authorize?state=${input.state}`,
        pending: fakePending,
      }));

      const { authorizationUrl } = await startMcpConnectorAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
        body: mcpBody,
      });
      const state1 = new URL(authorizationUrl).searchParams.get('state') ?? '';
      mockedCompleteMcp.mockResolvedValueOnce('conn-123');
      expect(
        await completeOAuthCallback(deps, {
          code: 'code-ok',
          state: state1,
          iss: 'https://auth.example.test',
          createdBy: 'owner',
        }),
      ).toEqual({
        kind: 'mcp-connector',
        origin: 'http://localhost:8787',
        teamId: s.team.id,
        connectorId: 'conn-123',
      });

      const { authorizationUrl: url2 } = await startMcpConnectorAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
        body: mcpBody,
      });
      const state2 = new URL(url2).searchParams.get('state') ?? '';
      mockedCompleteMcp.mockRejectedValueOnce(new McpOAuthError('conflict'));
      await expect(
        completeOAuthCallback(deps, { code: 'c2', state: state2, createdBy: 'owner' }),
      ).rejects.toMatchObject({ reason: 'conflict', kind: 'mcp-connector' });

      const { authorizationUrl: url3 } = await startMcpConnectorAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
        body: mcpBody,
      });
      const state3 = new URL(url3).searchParams.get('state') ?? '';
      mockedCompleteMcp.mockRejectedValueOnce(new McpOAuthError('exchange'));
      await expect(
        completeOAuthCallback(deps, { code: 'c3', state: state3, createdBy: 'owner' }),
      ).rejects.toMatchObject({ reason: 'exchange-failed', kind: 'mcp-connector' });

      const { authorizationUrl: url4 } = await startMcpConnectorAuthorize(deps, {
        teamId: s.team.id,
        origin: 'http://localhost:8787',
        body: mcpBody,
      });
      const state4 = new URL(url4).searchParams.get('state') ?? '';
      mockedCompleteMcp.mockRejectedValueOnce(new Error('boom-unexpected'));
      await expect(
        completeOAuthCallback(deps, { code: 'c4', state: state4, createdBy: 'owner' }),
      ).rejects.toThrow('boom-unexpected');
    } finally {
      s.dispose();
    }
  });
});
