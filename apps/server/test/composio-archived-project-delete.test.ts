import { COMPOSIO_CATALOG_ID } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { mcpConnector, project as projectTable } from '../src/db/schema.js';
import { bootServer, req } from './helpers.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function setupComposioProjectConnector(archived: boolean) {
  const calls: { method: string; url: string }[] = [];
  const s = bootServer({
    mcpFetch: async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = init?.method ?? 'GET';
      calls.push({ method, url });
      if (url.includes('/toolkits')) {
        return jsonResponse({ items: [{ slug: 'gmail', name: 'Gmail', no_auth: false }] });
      }
      if (method === 'DELETE' && url.includes('/connected_accounts/')) {
        return new Response(null, { status: 204 });
      }
      return jsonResponse({
        id: 'ca-live-account-999',
        status: 'ACTIVE',
        is_disabled: false,
      });
    },
  });

  const keyRes = await req(s.app, 'PUT', `/api/teams/${s.team.id}/mcp-connectors/composio/key`, {
    apiKey: 'composio-test-key-1234',
  });
  expect(keyRes.status).toBe(200);
  calls.length = 0;

  const projectId = archived ? 'proj-archived' : 'proj-active';
  const now = Date.now();
  s.db
    .insert(projectTable)
    .values({
      id: projectId,
      teamId: s.team.id,
      name: archived ? 'Archived Project' : 'Active Project',
      archivedAt: archived ? now : null,
    })
    .run();

  const connectorId = archived ? 'conn-archived-composio' : 'conn-active-composio';
  s.db
    .insert(mcpConnector)
    .values({
      id: connectorId,
      teamId: s.team.id,
      slug: 'gmail',
      label: 'Gmail',
      catalogId: COMPOSIO_CATALOG_ID,
      scope: 'project',
      projectId,
      url: 'https://mcp.composio.dev/s/test-session',
      headerNames: ['x-api-key'],
      authKind: 'composio',
      status: 'connected',
      statusReason: null,
      composioSession: 'sess-1',
      composioAccount: 'ca-live-account-999',
      createdAt: now,
      updatedAt: now,
    })
    .run();

  return { s, calls, projectId, connectorId };
}

describe('Composio MCP connector archived project guard', () => {
  test('DELETE on archived project returns 409 without revoking external Composio account', async () => {
    const { s, calls, connectorId } = await setupComposioProjectConnector(true);

    const res = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/mcp-connectors/${connectorId}`);

    expect(res.status).toBe(409);
    expect(calls).toEqual([]);
    const row = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, connectorId)).get();
    expect(row).toBeDefined();
  });

  test('POST /composio/:cid/complete on archived project returns 409 without calling Composio', async () => {
    const { s, calls, connectorId } = await setupComposioProjectConnector(true);

    const res = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/mcp-connectors/composio/${connectorId}/complete`,
    );

    expect(res.status).toBe(409);
    expect(calls).toEqual([]);
  });

  test('DELETE on active project revokes external Composio account and removes row', async () => {
    const { s, calls, connectorId } = await setupComposioProjectConnector(false);

    const res = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/mcp-connectors/${connectorId}`);

    expect(res.status).toBe(204);
    expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('ca-live-account-999'))).toBe(
      true,
    );
    const row = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, connectorId)).get();
    expect(row).toBeUndefined();
  });
});
