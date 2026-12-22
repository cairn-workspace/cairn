import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { mcpConnector } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  createMcpConnector,
  deleteMcpConnector,
  listMcpConnectors,
  updateMcpConnector,
} from '../src/services/integrations/mcp-servers-crud.js';
import {
  type McpConnectorDeps,
  openHeaders,
  openStdioEnv,
} from '../src/services/integrations/mcp-servers-store.js';
import { bootServer, type TestServer } from './helpers.js';

function connectorDeps(s: TestServer): McpConnectorDeps {
  return {
    db: s.db,
    box: s.secretBox,
    fetch: globalThis.fetch,
    oauthFetch: globalThis.fetch,
    oauthState: { registrations: new Map(), refreshes: new Map() },
  };
}

describe('mcp-servers-crud', () => {
  test('lists, creates, and deletes stdio, catalog, and custom connectors', () => {
    const s = bootServer();
    const deps = connectorDeps(s);
    const teamId = s.team.id;

    expect(listMcpConnectors(deps, teamId)).toEqual([]);

    const plainStdio = createMcpConnector(deps, teamId, {
      kind: 'stdio',
      slug: 'local-echo',
      label: 'Local Echo',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-everything'],
    });
    expect(plainStdio.transport).toBe('stdio');
    expect(plainStdio.command).toBe('npx');
    expect(plainStdio.args).toEqual(['-y', '@modelcontextprotocol/server-everything']);
    expect(plainStdio.authKind).toBe('none');
    expect(plainStdio.status).toBe('unchecked');
    expect(plainStdio.headerNames).toEqual([]);

    const plainRow = s.db
      .select()
      .from(mcpConnector)
      .where(eq(mcpConnector.id, plainStdio.id))
      .get();
    expect(plainRow?.valuesCipher).toBeNull();

    const envStdio = createMcpConnector(deps, teamId, {
      kind: 'stdio',
      slug: 'env-echo',
      label: 'Env Echo',
      command: 'npx',
      args: ['-y', 'demo-server'],
      env: { API_KEY: 'secret-val', REGION: 'us-west' },
    });
    const envRow = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, envStdio.id)).get();
    expect(envRow?.valuesCipher).not.toBeNull();
    expect(envRow ? openStdioEnv(deps, envRow) : {}).toEqual({
      API_KEY: 'secret-val',
      REGION: 'us-west',
    });

    const catalog = createMcpConnector(deps, teamId, {
      kind: 'catalog',
      catalogId: 'github',
      slug: 'gh-main',
      token: 'ghp_testtoken123',
      options: { readonly: 'true' },
    });
    expect(catalog.catalogId).toBe('github');
    expect(catalog.transport).toBe('http');
    expect(catalog.url).toBe('https://api.githubcopilot.com/mcp/');
    expect(catalog.authKind).toBe('static');

    expect(() =>
      createMcpConnector(deps, teamId, {
        kind: 'catalog',
        catalogId: 'nonexistent-catalog-id',
        slug: 'bad-cat',
        token: 'tok',
      }),
    ).toThrow(HttpError);

    const custom = createMcpConnector(deps, teamId, {
      kind: 'custom',
      slug: 'custom-api',
      label: 'Custom API',
      url: 'https://mcp.example.com/v1',
      headers: { authorization: 'Bearer custom-tok' },
    });
    expect(custom.catalogId).toBeNull();
    expect(custom.label).toBe('Custom API');
    expect(custom.url).toBe('https://mcp.example.com/v1');
    expect(custom.authKind).toBe('static');

    const customNoHeaders = createMcpConnector(deps, teamId, {
      kind: 'custom',
      slug: 'custom-open',
      label: 'Custom Open',
      url: 'https://open.example.com/mcp',
    });
    expect(customNoHeaders.authKind).toBe('none');

    expect(() =>
      createMcpConnector(deps, teamId, {
        kind: 'custom',
        slug: 'custom-api',
        label: 'Duplicate',
        url: 'https://mcp.example.com/v2',
      }),
    ).toThrow(HttpError);

    expect(listMcpConnectors(deps, teamId)).toHaveLength(5);
    expect(listMcpConnectors(deps, 'other-team')).toEqual([]);

    expect(deleteMcpConnector(deps, 'other-team', custom.id)).toBe(false);
    expect(deleteMcpConnector(deps, teamId, 'missing-id')).toBe(false);
    expect(deleteMcpConnector(deps, teamId, custom.id)).toBe(true);
    expect(deleteMcpConnector(deps, teamId, custom.id)).toBe(false);
    expect(listMcpConnectors(deps, teamId)).toHaveLength(4);
  });

  test('updates custom HTTP connectors and enforces origin and field guards', () => {
    const s = bootServer();
    const deps = connectorDeps(s);
    const teamId = s.team.id;

    const created = createMcpConnector(deps, teamId, {
      kind: 'custom',
      slug: 'custom-http',
      label: 'Initial Label',
      url: 'https://alpha.example.com/v1',
      headers: { 'x-api-key': 'k1' },
    });

    s.db
      .update(mcpConnector)
      .set({ status: 'connected', toolCount: 3 })
      .where(eq(mcpConnector.id, created.id))
      .run();

    const labelOnly = updateMcpConnector(deps, teamId, created.id, {
      label: 'Renamed Label',
    });
    expect(labelOnly.targetChanged).toBe(false);
    expect(labelOnly.record.label).toBe('Renamed Label');
    expect(labelOnly.record.status).toBe('connected');
    expect(labelOnly.record.updatedAt).toBeGreaterThan(created.updatedAt);

    expect(() => updateMcpConnector(deps, teamId, created.id, { token: 'bad' })).toThrow(HttpError);
    expect(() => updateMcpConnector(deps, teamId, created.id, { options: { a: '1' } })).toThrow(
      HttpError,
    );
    expect(() =>
      updateMcpConnector(deps, teamId, created.id, {
        url: 'https://beta.example.com/v1',
      }),
    ).toThrow(HttpError);

    const sameOrigin = updateMcpConnector(deps, teamId, created.id, {
      url: 'https://alpha.example.com/v2',
    });
    expect(sameOrigin.targetChanged).toBe(true);
    expect(sameOrigin.record.url).toBe('https://alpha.example.com/v2');
    expect(sameOrigin.record.status).toBe('unchecked');
    const rowAfterSameOrigin = s.db
      .select()
      .from(mcpConnector)
      .where(eq(mcpConnector.id, created.id))
      .get();
    expect(rowAfterSameOrigin ? openHeaders(deps, rowAfterSameOrigin) : {}).toEqual({
      'x-api-key': 'k1',
    });

    const newOrigin = updateMcpConnector(deps, teamId, created.id, {
      url: 'https://beta.example.com/mcp',
      headers: {},
    });
    expect(newOrigin.targetChanged).toBe(true);
    expect(newOrigin.record.url).toBe('https://beta.example.com/mcp');
    expect(newOrigin.record.authKind).toBe('none');
  });

  test('updates stdio connectors with command, args, keepEnvKeys, and env merge', () => {
    const s = bootServer();
    const deps = connectorDeps(s);
    const teamId = s.team.id;

    const created = createMcpConnector(deps, teamId, {
      kind: 'stdio',
      slug: 'stdio-upd',
      label: 'Stdio Upd',
      command: 'npx',
      args: ['-y', 'pkg-a'],
      env: { KEEP_ME: 'v1', DROP_ME: 'v2' },
    });

    s.db
      .update(mcpConnector)
      .set({
        iconUrl: 'https://example.com/icon.png',
        machineAvailability: { m1: { available: true, checkedAt: Date.now() } },
      })
      .where(eq(mcpConnector.id, created.id))
      .run();

    const updated = updateMcpConnector(deps, teamId, created.id, {
      args: ['-y', 'pkg-b'],
      keepEnvKeys: ['KEEP_ME', 'NON_EXISTENT'],
      env: { ADDED: 'v3' },
    });
    expect(updated.targetChanged).toBe(true);
    expect(updated.record.command).toBe('npx');
    expect(updated.record.args).toEqual(['-y', 'pkg-b']);

    const row = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, created.id)).get();
    expect(row?.iconUrl).toBeNull();
    expect(row?.machineAvailability).toBeNull();
    expect(row ? openStdioEnv(deps, row) : {}).toEqual({
      KEEP_ME: 'v1',
      ADDED: 'v3',
    });
  });

  test('updates catalog connectors and enforces authKind guards for github-app, composio, and oauth', () => {
    const s = bootServer();
    const deps = connectorDeps(s);
    const teamId = s.team.id;

    const cat = createMcpConnector(deps, teamId, {
      kind: 'catalog',
      catalogId: 'github',
      slug: 'gh-upd',
      token: 'ghp_first',
      options: { readonly: 'true' },
    });

    expect(() =>
      updateMcpConnector(deps, teamId, cat.id, { url: 'https://evil.example.com' }),
    ).toThrow(HttpError);
    expect(() => updateMcpConnector(deps, teamId, cat.id, { headers: { a: 'b' } })).toThrow(
      HttpError,
    );

    const catUpdated = updateMcpConnector(deps, teamId, cat.id, {
      token: 'ghp_second',
    });
    expect(catUpdated.targetChanged).toBe(true);
    const catRow = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, cat.id)).get();
    expect(catRow ? openHeaders(deps, catRow) : {}).toMatchObject({
      Authorization: 'Bearer ghp_second',
      'X-MCP-Readonly': 'true',
    });

    const now = Date.now();
    s.db
      .insert(mcpConnector)
      .values([
        {
          id: 'gh-app-1',
          teamId,
          slug: 'gh-app',
          label: 'GitHub App',
          catalogId: null,
          transport: 'http',
          url: 'https://api.githubcopilot.com/mcp/',
          command: null,
          args: null,
          origin: 'cairn',
          headerNames: [],
          valuesCipher: null,
          authKind: 'github-app',
          status: 'connected',
          statusReason: null,
          toolCount: 1,
          checkedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'composio-1',
          teamId,
          slug: 'composio-conn',
          label: 'Composio',
          catalogId: null,
          transport: 'http',
          url: 'https://backend.composio.dev/mcp',
          command: null,
          args: null,
          origin: 'cairn',
          headerNames: [],
          valuesCipher: null,
          authKind: 'composio',
          status: 'connected',
          statusReason: null,
          toolCount: 1,
          checkedAt: now,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'oauth-custom-1',
          teamId,
          slug: 'oauth-custom',
          label: 'OAuth Custom',
          catalogId: null,
          transport: 'http',
          url: 'https://oauth-a.example.com/mcp',
          command: null,
          args: null,
          origin: 'cairn',
          headerNames: [],
          valuesCipher: null,
          authKind: 'oauth',
          authRevision: 1,
          oauthMeta: {
            issuer: 'https://oauth-a.example.com',
            authorizationServerUrl: 'https://oauth-a.example.com',
            authorizationEndpoint: 'https://oauth-a.example.com/authorize',
            tokenEndpoint: 'https://oauth-a.example.com/token',
            tokenAuthMethods: ['none'],
            resource: 'https://oauth-a.example.com/mcp',
            redirectUri: 'https://cairn.example.com/oauth/callback',
            scope: null,
          },
          oauthCipher: deps.box.seal(JSON.stringify({ accessToken: 'tok-1' })),
          status: 'connected',
          statusReason: null,
          toolCount: 1,
          checkedAt: now,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const ghLabelOnly = updateMcpConnector(deps, teamId, 'gh-app-1', { label: 'GitHub App 2' });
    expect(ghLabelOnly.targetChanged).toBe(false);
    expect(ghLabelOnly.record.label).toBe('GitHub App 2');
    expect(() => updateMcpConnector(deps, teamId, 'gh-app-1', { token: 'x' })).toThrow(HttpError);
    expect(() => updateMcpConnector(deps, teamId, 'gh-app-1', { headers: { a: '1' } })).toThrow(
      HttpError,
    );
    expect(() => updateMcpConnector(deps, teamId, 'gh-app-1', { options: { k: 'v' } })).toThrow(
      HttpError,
    );
    expect(() =>
      updateMcpConnector(deps, teamId, 'gh-app-1', { url: 'https://other.example.com' }),
    ).toThrow(HttpError);

    const composioLabelOnly = updateMcpConnector(deps, teamId, 'composio-1', {
      label: 'Composio 2',
    });
    expect(composioLabelOnly.targetChanged).toBe(false);
    expect(composioLabelOnly.record.label).toBe('Composio 2');
    expect(() => updateMcpConnector(deps, teamId, 'composio-1', { token: 'x' })).toThrow(HttpError);
    expect(() => updateMcpConnector(deps, teamId, 'composio-1', { headers: { a: '1' } })).toThrow(
      HttpError,
    );
    expect(() => updateMcpConnector(deps, teamId, 'composio-1', { options: { k: 'v' } })).toThrow(
      HttpError,
    );
    expect(() =>
      updateMcpConnector(deps, teamId, 'composio-1', { url: 'https://other.example.com' }),
    ).toThrow(HttpError);
    expect(() =>
      updateMcpConnector(deps, teamId, 'oauth-custom-1', { headers: { a: '1' } }),
    ).toThrow(HttpError);
    expect(() =>
      updateMcpConnector(deps, teamId, 'oauth-custom-1', { options: { k: 'v' } }),
    ).toThrow(HttpError);

    const sameOriginOauth = updateMcpConnector(deps, teamId, 'oauth-custom-1', {
      url: 'https://oauth-a.example.com/mcp-v2',
    });
    expect(sameOriginOauth.targetChanged).toBe(true);
    const sameOauthRow = s.db
      .select()
      .from(mcpConnector)
      .where(eq(mcpConnector.id, 'oauth-custom-1'))
      .get();
    expect(sameOauthRow?.authRevision).toBe(1);
    expect(sameOauthRow?.oauthCipher).not.toBeNull();

    const diffOriginOauth = updateMcpConnector(deps, teamId, 'oauth-custom-1', {
      url: 'https://oauth-b.example.com/mcp',
    });
    expect(diffOriginOauth.targetChanged).toBe(true);
    const diffOauthRow = s.db
      .select()
      .from(mcpConnector)
      .where(eq(mcpConnector.id, 'oauth-custom-1'))
      .get();
    expect(diffOauthRow?.authRevision).toBe(2);
    expect(diffOauthRow?.oauthMeta).toBeNull();
    expect(diffOauthRow?.oauthCipher).toBeNull();
  });
});
