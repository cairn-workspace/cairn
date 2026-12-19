import { COMPOSIO_API_KEY_SECRET, isComposioSecretName, mcpCatalogEntry } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { secret } from '../src/db/schema.js';
import { openGrantedSecretValue } from '../src/services/integrations/secrets.js';
import { bootServer, req } from './helpers.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mcpProbeResponse(url: string, body: unknown): Response | null {
  if (!url.startsWith('https://mcp.composio.dev/')) return null;
  const parsed =
    typeof body === 'string' ? (JSON.parse(body) as { id?: number; method?: string }) : {};
  if (parsed.method === 'initialize') {
    return jsonResponse({
      jsonrpc: '2.0',
      id: parsed.id ?? 1,
      result: {
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'composio-mcp', version: '1.0.0' },
      },
    });
  }
  if (parsed.method === 'notifications/initialized') {
    return new Response(null, { status: 202 });
  }
  if (parsed.method === 'tools/list') {
    return jsonResponse({
      jsonrpc: '2.0',
      id: parsed.id ?? 2,
      result: {
        tools: [
          {
            name: 'GMAIL_SEND_EMAIL',
            description: 'Send an email',
            inputSchema: { type: 'object', properties: {} },
          },
        ],
      },
    });
  }
  return jsonResponse({ jsonrpc: '2.0', id: parsed.id ?? 1, result: {} });
}

describe('composio adapter and connector directory', () => {
  test('GET /directory returns 60+ remoteMcp entries and composioConfigured flag', async () => {
    const s = await bootServer();
    const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/directory`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { remoteMcp: unknown[]; composioConfigured: boolean };
    expect(body.composioConfigured).toBe(false);
    expect(body.remoteMcp.length).toBeGreaterThanOrEqual(60);

    const appsRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/composio`);
    expect(appsRes.status).toBe(200);
    expect(await appsRes.json()).toEqual({ configured: false, apps: [] });
  });

  test('mcpCatalogEntry resolves official remote MCP entries like stripe and atlassian', () => {
    const stripe = mcpCatalogEntry('stripe');
    expect(stripe).toBeDefined();
    expect(stripe?.url).toBe('https://mcp.stripe.com');
    expect(stripe?.auth).toEqual(['oauth']);

    const atlassian = mcpCatalogEntry('atlassian');
    expect(atlassian).toBeDefined();
    expect(atlassian?.url).toBe('https://mcp.atlassian.com/v2/mcp');
    expect(atlassian?.auth).toEqual(['oauth']);
  });

  test('PUT /composio/key probes, encrypts, and rejects invalid keys', async () => {
    const validKey = 'aaaaaaaa1111';
    const seenKeys: string[] = [];
    const s = await bootServer({
      mcpFetch: async (input, init) => {
        const request = new Request(input, init);
        const key = request.headers.get('x-api-key') ?? '';
        seenKeys.push(key);
        if (key !== validKey) {
          return jsonResponse({ error: 'unauthorized' }, 401);
        }
        return jsonResponse({ items: [], next_cursor: null });
      },
    });

    const badRes = await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: 'bbbbbbbb2222',
    });
    expect(badRes.status).toBe(400);
    const badText = await badRes.text();
    expect(badText).not.toContain('bbbbbbbb2222');

    const okRes = await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: validKey,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ configured: true });
    expect(seenKeys).toEqual(['bbbbbbbb2222', validKey]);

    // Verify stored encrypted in DB, never plaintext, and directory reports configured: true
    const row = s.db.select().from(secret).where(eq(secret.name, COMPOSIO_API_KEY_SECRET)).get();
    expect(row).toBeDefined();
    expect(row?.valueCipher).not.toContain(validKey);
    expect(s.ctx.secretBox.open(row?.valueCipher ?? '')).toBe(validKey);

    const dirRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/directory`);
    expect(dirRes.status).toBe(200);
    expect(((await dirRes.json()) as { composioConfigured: boolean }).composioConfigured).toBe(
      true,
    );

    const delRes = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/mcp-connectors/composio/key`,
    );
    expect(delRes.status).toBe(204);
  });

  test('POST /composio/connect and /complete handle OAuth redirect, active check, and delete', async () => {
    let accountStatus = 'INITIATED';
    let revokedAccountId: string | null = null;
    const validKey = 'cmp_live_connect_key_98765';

    const s = await bootServer({
      mcpFetch: async (input, init) => {
        const request = new Request(input, init);
        const url = request.url;
        const bodyText = init?.body ? String(init.body) : undefined;
        const mcpRes = mcpProbeResponse(url, bodyText);
        if (mcpRes !== null) return mcpRes;

        if (url.includes('/toolkits')) {
          return jsonResponse({
            items: [
              {
                slug: 'gmail',
                name: 'Gmail',
                meta: { description: 'Read and send email', tools_count: 12 },
                no_auth: false,
              },
              {
                slug: 'hackernews',
                name: 'Hacker News',
                meta: { description: 'Top HN stories', tools_count: 4 },
                no_auth: true,
              },
            ],
          });
        }
        if (url.endsWith('/tool_router/session')) {
          return jsonResponse({
            session_id: 'sess_123',
            mcp: { url: 'https://mcp.composio.dev/tool_router/sess_123/mcp?secret=hidden' },
          });
        }
        if (url.endsWith('/tool_router/session/sess_123/link')) {
          return jsonResponse({
            redirect_url: 'https://accounts.google.com/o/oauth2/auth?state=abc',
            connected_account_id: 'conn_acc_1',
          });
        }
        if (url.includes('/connected_accounts?')) {
          return jsonResponse({ items: [] });
        }
        if (url.endsWith('/connected_accounts/conn_acc_1')) {
          if (request.method === 'DELETE') {
            revokedAccountId = 'conn_acc_1';
            return new Response(null, { status: 204 });
          }
          return jsonResponse({
            id: 'conn_acc_1',
            status: accountStatus,
            is_disabled: false,
          });
        }
        return jsonResponse({ error: 'unexpected url' }, 500);
      },
    });

    await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: validKey,
    });

    // 1. OAuth toolkit returns redirect
    const connectRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/mcp-connectors/composio/connect`,
      { slug: 'gmail' },
    );
    expect(connectRes.status).toBe(200);
    const connectBody = (await connectRes.json()) as {
      status: string;
      authorizationUrl?: string;
      connector: { id: string; url: string | null; status: string };
    };
    expect(connectBody.status).toBe('redirect');
    expect(connectBody.authorizationUrl).toBe(
      'https://accounts.google.com/o/oauth2/auth?state=abc',
    );
    expect(connectBody.connector.url).toBe('https://mcp.composio.dev');
    expect(connectBody.connector.status).toBe('needs_auth');

    // 2. Complete after user finishes OAuth -> ACTIVE + MCP probe -> connected
    accountStatus = 'ACTIVE';
    const completeRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/mcp-connectors/composio/${connectBody.connector.id}/complete`,
    );
    expect(completeRes.status).toBe(200);
    const completed = (await completeRes.json()) as {
      id: string;
      status: string;
      toolCount: number | null;
      url: string | null;
    };
    expect(completed.status).toBe('connected');
    expect(completed.toolCount).toBe(1);
    expect(completed.url).toBe('https://mcp.composio.dev');

    // 3. noAuth toolkit connects immediately
    const hnRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/mcp-connectors/composio/connect`,
      { slug: 'hackernews' },
    );
    expect(hnRes.status).toBe(200);
    const hnBody = (await hnRes.json()) as {
      status: string;
      connector: { status: string; toolCount: number | null };
    };
    expect(hnBody.status).toBe('connected');
    expect(hnBody.connector.status).toBe('connected');

    // 4. Delete revokes Composio account
    const deleteRes = await req(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/mcp-connectors/${connectBody.connector.id}`,
    );
    expect(deleteRes.status).toBe(204);
    expect(revokedAccountId).toBe('conn_acc_1');
  });

  test('isComposioSecretName blocks composio.api-key from worker secret access', async () => {
    expect(isComposioSecretName(COMPOSIO_API_KEY_SECRET)).toBe(true);
    expect(isComposioSecretName('COMPOSIO.API-KEY')).toBe(true);
    expect(isComposioSecretName('STRIPE_KEY')).toBe(false);

    const s = await bootServer({
      mcpFetch: async () => jsonResponse({ items: [] }),
    });

    await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
      apiKey: 'cmp_live_secret_do_not_leak',
    });

    const row = s.db.select().from(secret).where(eq(secret.name, COMPOSIO_API_KEY_SECRET)).get();
    expect(row).toBeDefined();

    // Blocked from worker get_secret even if somehow granted
    const opened = openGrantedSecretValue(
      { db: s.db, box: s.ctx.secretBox },
      s.team.id,
      [row!.id],
      null,
      COMPOSIO_API_KEY_SECRET,
    );
    expect(opened).toBeNull();
  });
});
