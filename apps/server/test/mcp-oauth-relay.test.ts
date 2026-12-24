import {
  clearRegisteredSecretsForTest,
  extractRelayedCallbackQuery,
  redactText,
  validateLoopbackCallbackRequest,
} from '@cairn/shared';
import { McpServer, WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { mcpConnector } from '../src/db/schema.js';
import { MCP_OAUTH_RELAY_TTL_MS } from '../src/services/providers/oauth.js';
import { bootServer, redeemTestPairing, req } from './helpers.js';

afterEach(() => {
  clearRegisteredSecretsForTest();
  vi.useRealTimers();
});

const AS = 'https://auth.vendor.test';
const LINEAR = 'https://mcp.linear.app/mcp';

function createStubOAuthWorld(oauthCode = 'oauth_relay_code_998877') {
  const seen: { url: string; method: string }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    seen.push({ url: url.href, method: request.method });
    if (url.pathname === '/.well-known/oauth-protected-resource/mcp') {
      return new Response(
        JSON.stringify({
          resource: LINEAR,
          authorization_servers: [AS],
          scopes_supported: ['read'],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.origin === AS && url.pathname === '/.well-known/oauth-authorization-server') {
      return new Response(
        JSON.stringify({
          issuer: AS,
          authorization_endpoint: `${AS}/authorize`,
          token_endpoint: `${AS}/token`,
          registration_endpoint: `${AS}/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          authorization_response_iss_parameter_supported: true,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.origin === AS && url.pathname === '/register') {
      return new Response(JSON.stringify({ client_id: 'relay-client-1', redirect_uris: [] }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (url.origin === AS && url.pathname === '/token') {
      const body = await request.text();
      const params = new URLSearchParams(body);
      if (params.get('code') !== oauthCode) {
        return new Response(JSON.stringify({ error: 'invalid_grant' }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(
        JSON.stringify({
          access_token: 'relay-at-secret-1122',
          refresh_token: 'relay-rt-secret-3344',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.href === LINEAR) {
      const server = new McpServer({ name: 'linear', version: '1.0' });
      server.registerTool('list_issues', { description: 'List issues' }, async () => ({
        content: [],
      }));
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      await server.connect(transport);
      return transport.handleRequest(request);
    }
    return new Response('not found', { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch, seen };
}

describe('shared loopback validation helpers', () => {
  test('validates loopback Host header, method, and path strictly', () => {
    expect(
      validateLoopbackCallbackRequest({
        host: '127.0.0.1:8787',
        method: 'GET',
        pathname: '/api/oauth/callback',
        expectedPath: '/api/oauth/callback',
      }),
    ).toBe(true);
    expect(
      validateLoopbackCallbackRequest({
        host: 'localhost:8787',
        method: 'HEAD',
        pathname: '/api/oauth/callback',
        expectedPath: '/api/oauth/callback',
      }),
    ).toBe(true);
    expect(
      validateLoopbackCallbackRequest({
        host: '[::1]:8787',
        method: 'GET',
        pathname: '/api/oauth/callback',
        expectedPath: '/api/oauth/callback',
      }),
    ).toBe(true);
    expect(
      validateLoopbackCallbackRequest({
        host: undefined,
        method: 'GET',
        pathname: '/api/oauth/callback',
        expectedPath: '/api/oauth/callback',
      }),
    ).toBe(false);
    expect(
      validateLoopbackCallbackRequest({
        host: 'evil.example.com:8787',
        method: 'GET',
        pathname: '/api/oauth/callback',
        expectedPath: '/api/oauth/callback',
      }),
    ).toBe(false);
    expect(
      validateLoopbackCallbackRequest({
        host: '127.0.0.1:8787',
        method: 'POST',
        pathname: '/api/oauth/callback',
        expectedPath: '/api/oauth/callback',
      }),
    ).toBe(false);
    expect(
      validateLoopbackCallbackRequest({
        host: '127.0.0.1:8787',
        method: 'GET',
        pathname: '/other',
        expectedPath: '/api/oauth/callback',
      }),
    ).toBe(false);
  });

  test('extractRelayedCallbackQuery extracts query only and rejects non-loopback or bad state', () => {
    const ok = extractRelayedCallbackQuery(
      'http://127.0.0.1:8787/api/oauth/callback?code=abc12345&state=st-1&iss=https%3A%2F%2Fauth.vendor.test#frag',
      { port: 8787, path: '/api/oauth/callback', state: 'st-1' },
    );
    expect(ok).toEqual({
      ok: true,
      query: 'code=abc12345&state=st-1&iss=https%3A%2F%2Fauth.vendor.test',
    });

    expect(
      extractRelayedCallbackQuery('https://evil.example/api/oauth/callback?code=x&state=st-1', {
        port: 8787,
        path: '/api/oauth/callback',
        state: 'st-1',
      }),
    ).toEqual({ ok: false, reason: 'non_loopback_host' });

    expect(
      extractRelayedCallbackQuery('http://127.0.0.1:8787/api/oauth/callback?code=x&state=wrong', {
        port: 8787,
        path: '/api/oauth/callback',
        state: 'st-1',
      }),
    ).toEqual({ ok: false, reason: 'state_mismatch' });
  });
});

describe('remote MCP OAuth callback relay routes', () => {
  test('issues 128-bit flowId with server loopback callback, replays one local GET without redirects, registers secrets, and enforces single-use', async () => {
    const oauthCode = 'oauth_relay_code_998877';
    const world = createStubOAuthWorld(oauthCode);
    const replayCalls: { url: string; redirect?: string }[] = [];

    let serverApp: ReturnType<typeof bootServer>['app'];
    const s = bootServer({
      mcpFetch: world.fetch,
      remote: { listenHost: '0.0.0.0', listenPort: 9123 },
      oauthRelayFetch: async (input, init) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        replayCalls.push({ url, redirect: init?.redirect });
        return serverApp.request(url, { method: init?.method ?? 'GET', redirect: 'manual' });
      },
    });
    serverApp = s.app;

    const base = `/api/teams/${s.team.id}/mcp-connectors/oauth/relay`;
    const started = await req(s.app, 'POST', `${base}/start`, {
      kind: 'catalog',
      catalogId: 'linear',
      slug: 'linear',
    });
    expect(started.status).toBe(200);
    const startJson = (await started.json()) as {
      flowId: string;
      expiresAt: number;
      authorizationUrl: string;
      callback: { port: number; path: string; state: string };
    };
    expect(startJson.flowId).toMatch(/^[0-9a-f]{32}$/);
    expect(startJson.callback).toEqual({
      port: 9123,
      path: '/api/oauth/callback',
      state: expect.any(String),
    });
    const authUrl = new URL(startJson.authorizationUrl);
    expect(authUrl.searchParams.get('redirect_uri')).toBe(
      'http://127.0.0.1:9123/api/oauth/callback',
    );
    expect(authUrl.searchParams.get('state')).toBe(startJson.callback.state);

    const statusRes = await req(s.app, 'GET', `${base}/${startJson.flowId}`);
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toMatchObject({
      flowId: startJson.flowId,
      completed: false,
      result: null,
    });

    const badQueryUrl = await req(s.app, 'POST', `${base}/complete`, {
      flowId: startJson.flowId,
      query: `http://evil.test/steal?code=x&state=${startJson.callback.state}`,
    });
    expect(badQueryUrl.status).toBe(400);

    const badState = await req(s.app, 'POST', `${base}/complete`, {
      flowId: startJson.flowId,
      query: `code=${oauthCode}&state=wrong-state&iss=${encodeURIComponent(AS)}`,
    });
    expect(badState.status).toBe(400);

    const completed = await req(s.app, 'POST', `${base}/complete`, {
      flowId: startJson.flowId,
      query: `code=${oauthCode}&state=${encodeURIComponent(startJson.callback.state)}&iss=${encodeURIComponent(AS)}`,
    });
    expect(completed.status).toBe(200);
    const completedJson = (await completed.json()) as {
      status: string;
      connectorId?: string;
    };
    expect(completedJson.status).toBe('connected');
    expect(completedJson.connectorId).toBeTruthy();

    expect(replayCalls).toHaveLength(1);
    expect(replayCalls[0]?.redirect).toBe('manual');
    const replayedUrl = new URL(replayCalls[0]?.url ?? '');
    expect(replayedUrl.origin).toBe('http://127.0.0.1:9123');
    expect(replayedUrl.pathname).toBe('/api/oauth/callback');

    expect(redactText(`code was ${oauthCode}`)).toBe('code was [REDACTED]');
    expect(redactText('token was relay-at-secret-1122')).toBe('token was [REDACTED]');

    const rows = s.db.select().from(mcpConnector).all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'connected', toolCount: 1 });

    const replay = await req(s.app, 'POST', `${base}/complete`, {
      flowId: startJson.flowId,
      query: `code=${oauthCode}&state=${encodeURIComponent(startJson.callback.state)}`,
    });
    expect(replay.status).toBe(409);
  });

  test('binds flowId to the authenticated caller/session and expires flows after TTL', async () => {
    vi.useFakeTimers();
    const world = createStubOAuthWorld();
    const s = bootServer({
      authToken: 'owner-secret-token',
      mcpFetch: world.fetch,
      remote: { listenHost: '127.0.0.1', listenPort: 9123 },
      oauthRelayFetch: async () => new Response(null, { status: 302 }),
    });
    const pairing = await s.app.request('/api/remote/pairing', {
      method: 'POST',
      headers: { authorization: 'Bearer owner-secret-token' },
    });
    const { code } = (await pairing.json()) as { code: string };
    const paired = await redeemTestPairing(s.app, code, 'Phone');
    const { token: deviceToken } = (await paired.json()) as { token: string };

    const base = `/api/teams/${s.team.id}/mcp-connectors/oauth/relay`;
    const started = await s.app.request(`${base}/start`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer owner-secret-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ kind: 'catalog', catalogId: 'linear', slug: 'linear' }),
    });
    const { flowId, callback } = (await started.json()) as {
      flowId: string;
      callback: { state: string };
    };

    const foreignComplete = await s.app.request(`${base}/complete`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${deviceToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        flowId,
        query: `code=oauth_relay_code_998877&state=${callback.state}`,
      }),
    });
    expect(foreignComplete.status).toBe(404);

    const foreignStatus = await s.app.request(`${base}/${flowId}`, {
      headers: { authorization: `Bearer ${deviceToken}` },
    });
    expect(foreignStatus.status).toBe(404);

    vi.advanceTimersByTime(MCP_OAUTH_RELAY_TTL_MS + 1_000);
    const expired = await s.app.request(`${base}/complete`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer owner-secret-token',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        flowId,
        query: `code=oauth_relay_code_998877&state=${callback.state}`,
      }),
    });
    expect(expired.status).toBe(404);
  });

  test('cancel removes active flow and unknown flow returns 404', async () => {
    const world = createStubOAuthWorld();
    const s = bootServer({
      mcpFetch: world.fetch,
      remote: { listenHost: '127.0.0.1', listenPort: 9123 },
    });
    const base = `/api/teams/${s.team.id}/mcp-connectors/oauth/relay`;
    const started = await req(s.app, 'POST', `${base}/start`, {
      kind: 'catalog',
      catalogId: 'linear',
      slug: 'linear',
    });
    const { flowId } = (await started.json()) as { flowId: string };
    const cancelled = await req(s.app, 'POST', `${base}/cancel`, { flowId });
    expect(cancelled.status).toBe(204);
    const missing = await req(s.app, 'GET', `${base}/${flowId}`);
    expect(missing.status).toBe(404);
  });
});
