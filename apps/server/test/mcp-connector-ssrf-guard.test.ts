import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { mcpConnector } from '../src/db/schema.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];

function boot(): TestServer {
  const s = bootServer();
  servers.push(s);
  return s;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
});

describe('MCP connector HTTPS private/metadata host guard', () => {
  test('POST /api/teams/:id/mcp-connectors rejects non-allowlisted https private/metadata hosts with 403', async () => {
    const s = boot();
    const blockedUrls = [
      'https://169.254.169.254/latest/meta-data',
      'https://127.0.0.1:8443/mcp',
      'https://localhost/mcp',
    ];

    for (const [index, url] of blockedUrls.entries()) {
      const slug = `blocked-https-${index}`;
      const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/mcp-connectors`, {
        kind: 'custom',
        slug,
        label: `Blocked ${index}`,
        url,
        scope: 'global',
      });
      expect(res.status).toBe(403);
      const row = s.db.select().from(mcpConnector).where(eq(mcpConnector.slug, slug)).get();
      expect(row).toBeUndefined();
    }
  });

  test('PATCH /api/teams/:id/mcp-connectors/:cid rejects updating url to https private/metadata host with 403', async () => {
    const s = boot();
    const createRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/mcp-connectors`, {
      kind: 'custom',
      slug: 'public-mcp',
      label: 'Public MCP',
      url: 'https://mcp.example.com/sse',
      scope: 'global',
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string; url: string };

    const patchRes = await req(
      s.app,
      'PATCH',
      `/api/teams/${s.team.id}/mcp-connectors/${created.id}`,
      {
        url: 'https://169.254.169.254/mcp',
        headers: {},
      },
    );
    expect(patchRes.status).toBe(403);

    const row = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, created.id)).get();
    expect(row?.url).toBe('https://mcp.example.com/sse');
  });

  test('respects CAIRN_ALLOW_PRIVATE_MCP_HOSTS for allowlisted https loopback host only', async () => {
    const prev = process.env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS;
    process.env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS = '127.0.0.1';
    try {
      const s = boot();
      const allowedRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/mcp-connectors`, {
        kind: 'custom',
        slug: 'allowlisted-https-loopback',
        label: 'Allowlisted Loopback',
        url: 'https://127.0.0.1:8443/mcp',
        scope: 'global',
      });
      expect(allowedRes.status).toBe(201);

      const blockedRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/mcp-connectors`, {
        kind: 'custom',
        slug: 'non-allowlisted-metadata',
        label: 'Metadata',
        url: 'https://169.254.169.254/latest/meta-data',
        scope: 'global',
      });
      expect(blockedRes.status).toBe(403);
    } finally {
      if (prev === undefined) delete process.env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS;
      else process.env.CAIRN_ALLOW_PRIVATE_MCP_HOSTS = prev;
    }
  });
});
