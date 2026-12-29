import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { agentMemory, mcpConnector } from '../src/db/schema.js';
import {
  createMcpConnector,
  type McpConnectorDeps,
  openConnectorHeaders,
  stdioMcpServerSpecs,
  updateMcpConnector,
} from '../src/services/integrations/mcp-servers.js';
import { connectorEndpointBySlug } from '../src/services/integrations/mcp-servers-runtime.js';
import { openStdioEnv } from '../src/services/integrations/mcp-servers-store.js';
import { buildMachineSyncBundle } from '../src/services/integrations/skills-sync.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

async function call(
  app: Hono,
  method: string,
  path: string,
  opts: { cred?: string; body?: unknown } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  if (opts.cred) headers.authorization = `Bearer ${opts.cred}`;
  if (opts.body !== undefined) headers['content-type'] = 'application/json';
  return Promise.resolve(
    app.request(path, {
      method,
      headers,
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }),
  );
}

function connectorDeps(s: TestServer): McpConnectorDeps {
  return {
    db: s.db,
    box: s.secretBox,
    fetch: globalThis.fetch,
    oauthFetch: globalThis.fetch,
    oauthState: { registrations: new Map(), refreshes: new Map() },
  };
}

function stdioRow(
  s: TestServer,
  row: { id: string; slug: string; command: string; args: string[] },
) {
  const now = Date.now();
  return {
    teamId: s.team.id,
    label: row.slug,
    catalogId: null,
    transport: 'stdio' as const,
    url: null,
    origin: 'local' as const,
    sourceHarness: 'claude',
    sourceMachineId: null,
    machineAvailability: null,
    headerNames: [],
    valuesCipher: null,
    authKind: 'none' as const,
    status: 'unchecked' as const,
    statusReason: null,
    toolCount: null,
    checkedAt: null,
    createdAt: now,
    updatedAt: now,
    ...row,
  };
}

describe('work policies carry no MCP grant', () => {
  test('a PATCH that only names mcpServers is refused and no policy reports a grant', async () => {
    const s = bootServer();
    const patch = await call(s.app, 'PATCH', `/api/teams/${s.team.id}/work-policies/session`, {
      body: { mcpServers: ['ghost', 'demo'] },
    });
    expect(patch.status).toBe(400);
    await call(s.app, 'PATCH', `/api/teams/${s.team.id}/work-policies/session`, {
      body: { tools: [] },
    });
    const get = await call(s.app, 'GET', `/api/teams/${s.team.id}/routing-settings`);
    const settings = (await get.json()) as { policies: Record<string, unknown>[] };
    expect(settings.policies.length).toBeGreaterThan(0);
    for (const policy of settings.policies) expect(policy).not.toHaveProperty('mcpServers');
    s.dispose();
  });
});

describe('memory delete REST surface (02 section 4.4 "list/delete API shape-preserving"; DELETE same name [inferred])', () => {
  test('DELETE memories/{mid} -> 204; unknown memory = 404', async () => {
    const s: TestServer = bootServer();

    s.db
      .insert(agentMemory)
      .values({
        id: 'mem-1',
        agentId: 'a1',
        teamId: s.team.id,
        title: 't',
        content: 'c',
        projectId: null,
        sourceTodoId: null,
        sourceBuildId: null,
        createdAt: 1,
        updatedAt: 1,
      })
      .run();
    const base = `/api/teams/${s.team.id}/memories`;
    expect((await call(s.app, 'GET', base)).status).toBe(200);
    expect((await call(s.app, 'DELETE', `${base}/mem-x`)).status).toBe(404);
    expect((await call(s.app, 'DELETE', `/api/teams/other-team/memories/mem-1`)).status).toBe(404);
    expect((await call(s.app, 'DELETE', `${base}/mem-1`)).status).toBe(204);
    expect(await (await call(s.app, 'GET', base)).json()).toEqual([]);
    s.dispose();
  });
});

describe('stdio MCP connector persistence (s87)', () => {
  test('createMcpConnector persists stdio config and keeps env secret', () => {
    const s = bootServer();
    try {
      const rec = createMcpConnector(connectorDeps(s), s.team.id, {
        kind: 'stdio',
        slug: 'mytool',
        label: 'My Tool',
        command: 'npx',
        args: ['-y', '@acme/mcp'],
        env: { API_KEY: 'super-secret' },
      });
      expect(rec.transport).toBe('stdio');
      expect(rec.slug).toBe('mytool');
      expect(rec.command).toBe('npx');
      expect(rec.args).toEqual(['-y', '@acme/mcp']);
      expect(rec.headerNames).toEqual(['API_KEY']);
      expect(JSON.stringify(rec)).not.toContain('super-secret');
    } finally {
      s.dispose();
    }
  });
});

test('stdioMcpServerSpecs returns command/args/env and the cached tool list for worker dispatch', () => {
  const s = bootServer();
  try {
    const created = createMcpConnector(connectorDeps(s), s.team.id, {
      kind: 'stdio',
      slug: 'runner-tool',
      label: 'Runner Tool',
      command: 'npx',
      args: ['-y', '@acme/mcp'],
      env: { TOKEN: 'sekret' },
    });
    expect(JSON.stringify(created)).not.toContain('sekret');
    expect(stdioMcpServerSpecs({ db: s.db, box: s.secretBox }, s.team.id, null)).toEqual([
      { slug: 'runner-tool', command: 'npx', args: ['-y', '@acme/mcp'], env: { TOKEN: 'sekret' } },
    ]);

    const tools = [{ name: 'lookup', description: 'Look a thing up' }];
    s.db
      .update(mcpConnector)
      .set({ toolsJson: tools, toolCount: tools.length })
      .where(eq(mcpConnector.id, created.id))
      .run();
    expect(stdioMcpServerSpecs({ db: s.db, box: s.secretBox }, s.team.id, null)).toEqual([
      {
        slug: 'runner-tool',
        command: 'npx',
        args: ['-y', '@acme/mcp'],
        env: { TOKEN: 'sekret' },
        tools,
      },
    ]);
  } finally {
    s.dispose();
  }
});

test('stdioMcpServerSpecs skips disallowed-launcher rows without aborting valid connectors', () => {
  const s = bootServer();
  try {
    createMcpConnector(connectorDeps(s), s.team.id, {
      kind: 'stdio',
      slug: 'allowed-tool',
      label: 'Allowed Tool',
      command: 'npx',
      args: ['-y', '@acme/allowed'],
    });
    s.db
      .insert(mcpConnector)
      .values(
        stdioRow(s, {
          id: 'legacy-ssh-mcp',
          slug: 'browsermcp-mac',
          command: 'ssh',
          args: ['-T', 'macbook', 'npx @browsermcp/mcp'],
        }),
      )
      .run();

    expect(stdioMcpServerSpecs({ db: s.db, box: s.secretBox }, s.team.id, null)).toEqual([
      { slug: 'allowed-tool', command: 'npx', args: ['-y', '@acme/allowed'], env: {} },
    ]);
  } finally {
    s.dispose();
  }
});

test('a stdio MCP reaches every runner, not only the one it was limited to', () => {
  const s = bootServer();
  try {
    const now = Date.now();
    s.db
      .insert(mcpConnector)
      .values([
        {
          ...stdioRow(s, {
            id: 'from-runner-a',
            slug: 'iphone-use',
            command: 'npx',
            args: ['-y', 'iphone-use-mcp'],
          }),
          sourceMachineId: 'runner-a',
          machineAvailability: { 'runner-a': { available: true, reason: null, checkedAt: now } },
          status: 'connected',
        },
        {
          ...stdioRow(s, {
            id: 'missing-on-b',
            slug: 'missing-on-b',
            command: 'node',
            args: ['/opt/missing.js'],
          }),
          sourceMachineId: 'runner-a',
          machineAvailability: {
            'runner-a': { available: true, reason: null, checkedAt: now },
            'runner-b': { available: false, reason: 'command_not_found', checkedAt: now },
          },
          status: 'error',
          statusReason: 'command_not_found',
        },
      ])
      .run();

    const specsFor = (machineId: string) =>
      stdioMcpServerSpecs({ db: s.db, box: s.secretBox }, s.team.id, machineId).map(
        (spec) => spec.slug,
      );
    expect(specsFor('runner-b')).toEqual(['iphone-use']);
    expect(specsFor('runner-a')).toEqual(['iphone-use', 'missing-on-b']);
    expect(specsFor('runner-c')).toEqual(['iphone-use', 'missing-on-b']);
  } finally {
    s.dispose();
  }
});

test("cua-driver reaches every runner as Cairn's own program while a non-launcher command reaches none and says so", async () => {
  const s = bootServer();
  try {
    const now = Date.now();
    const checkedOnMac = { mac: { available: true, reason: null, checkedAt: now } };
    s.db
      .insert(mcpConnector)
      .values([
        {
          ...stdioRow(s, {
            id: 'cua-driver',
            slug: 'cua-driver',
            command: '/Users/me/.local/bin/cua-driver',
            args: ['mcp'],
          }),
          machineAvailability: checkedOnMac,
          status: 'connected',
        },
        {
          ...stdioRow(s, {
            id: 'computer-use',
            slug: 'computer-use',
            command: './Codex Computer Use.app/Contents/MacOS/SkyComputerUseClient',
            args: ['mcp'],
          }),
          machineAvailability: checkedOnMac,
          status: 'connected',
        },
        {
          ...stdioRow(s, {
            id: 'playwright',
            slug: 'playwright',
            command: 'npx',
            args: ['@playwright/mcp@latest'],
          }),
          machineAvailability: checkedOnMac,
          status: 'connected',
        },
      ])
      .run();

    const bundle = buildMachineSyncBundle(
      { db: s.db, box: s.secretBox, skillsDir: s.skillsDir },
      { id: 'mac', teamId: s.team.id },
    );
    expect(bundle.mcpServers.map((m) => [m.slug, m.command])).toEqual([
      ['cua-driver', 'cua-driver'],
      ['playwright', 'npx'],
    ]);

    const listed = (await (
      await call(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors`)
    ).json()) as Array<{ slug: string; status: string; statusReason: string | null }>;
    const statusOf = (slug: string) => {
      const row = listed.find((r) => r.slug === slug);
      return { status: row?.status, statusReason: row?.statusReason };
    };
    expect(statusOf('cua-driver')).toEqual({ status: 'connected', statusReason: null });
    expect(statusOf('computer-use')).toEqual({
      status: 'error',
      statusReason: 'launcher_not_allowed',
    });
    expect(statusOf('playwright')).toEqual({ status: 'connected', statusReason: null });
  } finally {
    s.dispose();
  }
});

test('a runner that never got an MCP is named on the row once the first check window has passed', async () => {
  const s = bootServer();
  try {
    const macbook = insertMachine(s, { name: 'macbook' });
    const twDev = insertMachine(s, { name: 'tw-dev' });
    const tenMinutesAgo = Date.now() - 10 * 60_000;
    s.db
      .insert(mcpConnector)
      .values([
        {
          ...stdioRow(s, {
            id: 'playwright',
            slug: 'playwright',
            command: 'npx',
            args: ['@playwright/mcp@latest'],
          }),
          machineAvailability: {
            [macbook]: { available: true, reason: null, checkedAt: tenMinutesAgo },
          },
          status: 'connected',
          updatedAt: tenMinutesAgo,
        },
        {
          ...stdioRow(s, { id: 'fresh', slug: 'fresh', command: 'npx', args: ['fresh-mcp'] }),
          machineAvailability: {
            [macbook]: { available: true, reason: null, checkedAt: Date.now() },
          },
          status: 'connected',
        },
      ])
      .run();

    const listed = (await (
      await call(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors`)
    ).json()) as Array<{
      slug: string;
      status: string;
      statusReason: string | null;
      machineAvailability?: Record<string, { available: boolean; reason: string | null }>;
    }>;
    const playwright = listed.find((row) => row.slug === 'playwright');
    expect(playwright).toMatchObject({ status: 'error', statusReason: 'not_synced' });
    expect(playwright?.machineAvailability?.[macbook]).toMatchObject({ available: true });
    expect(playwright?.machineAvailability?.[twDev]).toMatchObject({
      available: false,
      reason: 'not_synced',
    });
    expect(listed.find((row) => row.slug === 'fresh')).toMatchObject({
      status: 'connected',
      statusReason: null,
    });
  } finally {
    s.dispose();
  }
});

test('connectorEndpointBySlug delivers connected HTTP connectors and withholds needs_auth and revoked ones', async () => {
  const s = bootServer();
  try {
    const now = Date.now();
    const baseRow = {
      teamId: s.team.id,
      catalogId: null,
      transport: 'http' as const,
      command: null,
      args: null,
      origin: 'cairn' as const,
      sourceHarness: null,
      sourceMachineId: null,
      machineAvailability: null,
      headerNames: [],
      valuesCipher: null,
      authKind: 'none' as const,
      statusReason: null,
      toolCount: null,
      checkedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    s.db
      .insert(mcpConnector)
      .values([
        {
          ...baseRow,
          id: 'http-ready-1',
          slug: 'ready-remote',
          label: 'Ready Remote',
          url: 'https://mcp.example.com/ready',
          status: 'connected',
        },
        {
          ...baseRow,
          id: 'http-needs-auth-1',
          slug: 'needs-auth-remote',
          label: 'Needs Auth Remote',
          url: 'https://mcp.example.com/needs-auth',
          status: 'needs_auth',
        },
        {
          ...baseRow,
          id: 'http-revoked-1',
          slug: 'revoked-remote',
          label: 'Revoked Remote',
          url: 'https://mcp.example.com/revoked',
          status: 'revoked',
        },
      ])
      .run();

    expect(await connectorEndpointBySlug(connectorDeps(s), s.team.id, 'ready-remote')).toEqual({
      slug: 'ready-remote',
      transport: 'http',
      url: 'https://mcp.example.com/ready',
      headers: {},
    });
    expect(
      await connectorEndpointBySlug(connectorDeps(s), s.team.id, 'needs-auth-remote'),
    ).toBeNull();
    expect(await connectorEndpointBySlug(connectorDeps(s), s.team.id, 'revoked-remote')).toBeNull();
  } finally {
    s.dispose();
  }
});

describe('MCP connector stdio/http CRUD and secret isolation', () => {
  test('separates stdio envKeys from http headerNames and isolates openStdioEnv/openConnectorHeaders', () => {
    const s = bootServer();
    try {
      const deps = connectorDeps(s);
      const stdioRec = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'iso-stdio',
        label: 'Iso Stdio',
        command: 'npx',
        args: ['-y', '@acme/iso'],
        env: { SECRET_KEY: 'val-1' },
      });
      expect(stdioRec.envKeys).toEqual(['SECRET_KEY']);

      const httpRec = createMcpConnector(deps, s.team.id, {
        kind: 'custom',
        slug: 'iso-http',
        label: 'Iso Http',
        url: 'https://mcp.example.com/iso',
        headers: { 'x-api-key': 'hdr-1' },
      });
      expect(httpRec.envKeys).toEqual([]);
      expect(httpRec.headerNames).toEqual(['x-api-key']);

      const stdioRow = s.db
        .select()
        .from(mcpConnector)
        .where(eq(mcpConnector.id, stdioRec.id))
        .get();
      const httpRow = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, httpRec.id)).get();
      if (!stdioRow || !httpRow) throw new Error('rows missing');

      expect(openStdioEnv(deps, stdioRow)).toEqual({ SECRET_KEY: 'val-1' });
      expect(openStdioEnv(deps, { ...stdioRow, valuesCipher: null })).toEqual({});
      expect(openConnectorHeaders(deps, stdioRow)).toEqual({});
      expect(openConnectorHeaders(deps, httpRow)).toEqual({ 'x-api-key': 'hdr-1' });
    } finally {
      s.dispose();
    }
  });

  test('create and edit refuse project, runner and on/off fields; every MCP server is global', async () => {
    const s = bootServer();
    try {
      const base = `/api/teams/${s.team.id}/mcp-connectors`;
      const stdio = {
        kind: 'stdio',
        slug: 'stdio-everywhere',
        label: 'Stdio Everywhere',
        command: 'npx',
        args: ['-y', '@acme/p'],
      };
      for (const extra of [
        { scope: 'project' },
        { projectId: 'proj-1' },
        { machineIds: ['m-1'] },
        { enabled: false },
      ]) {
        expect((await call(s.app, 'POST', base, { body: { ...stdio, ...extra } })).status).toBe(
          400,
        );
      }
      const created = await call(s.app, 'POST', base, { body: stdio });
      expect(created.status).toBe(201);
      const record = (await created.json()) as Record<string, unknown> & { id: string };
      for (const key of ['scope', 'projectId', 'machineIds', 'enabled']) {
        expect(record).not.toHaveProperty(key);
      }
      for (const patch of [{ scope: 'global' }, { machineIds: [] }, { enabled: true }]) {
        expect((await call(s.app, 'PATCH', `${base}/${record.id}`, { body: patch })).status).toBe(
          400,
        );
      }
      const renamed = await call(s.app, 'PATCH', `${base}/${record.id}`, {
        body: { label: 'Renamed' },
      });
      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({
        label: 'Renamed',
        command: 'npx',
        args: ['-y', '@acme/p'],
      });
    } finally {
      s.dispose();
    }
  });

  test('updates stdio command, args, and env while keeping existing env on non-env patches', () => {
    const s = bootServer();
    try {
      const deps = connectorDeps(s);
      const created = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'stdio-edit',
        label: 'Stdio Edit',
        command: 'npx',
        args: ['-y', '@acme/v1'],
        env: { OLD_KEY: 'old-val' },
      });
      const now = Date.now();
      s.db
        .update(mcpConnector)
        .set({
          status: 'error',
          statusReason: 'command_not_found',
          machineAvailability: {
            'runner-a': { available: false, reason: 'command_not_found', checkedAt: now },
          },
        })
        .where(eq(mcpConnector.id, created.id))
        .run();

      const { record: afterCmd } = updateMcpConnector(deps, s.team.id, created.id, {
        command: 'node',
      });
      expect(afterCmd.command).toBe('node');
      expect(afterCmd.args).toEqual(['-y', '@acme/v1']);
      expect(afterCmd.envKeys).toEqual(['OLD_KEY']);
      expect(afterCmd).toMatchObject({ status: 'unchecked', statusReason: null });
      expect(
        s.db.select().from(mcpConnector).where(eq(mcpConnector.id, created.id)).get()
          ?.machineAvailability,
      ).toBeNull();

      const { record: afterArgs } = updateMcpConnector(deps, s.team.id, created.id, {
        args: ['server.js', '--port=3000'],
      });
      expect(afterArgs.command).toBe('node');
      expect(afterArgs.args).toEqual(['server.js', '--port=3000']);

      const { record: afterEnv } = updateMcpConnector(deps, s.team.id, created.id, {
        env: { NEW_KEY: 'new-val' },
      });
      expect(afterEnv.envKeys).toEqual(['NEW_KEY']);
      const row = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, created.id)).get();
      if (!row) throw new Error('row missing');
      expect(openStdioEnv(deps, row)).toEqual({ NEW_KEY: 'new-val' });
    } finally {
      s.dispose();
    }
  });

  test('resets UNCHECKED and returns targetChanged=true when updating stdio command, args, or env (#5911)', () => {
    const s = bootServer();
    try {
      const deps = {
        db: s.db,
        box: s.secretBox,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      };

      const created = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'stdio-unchecked-reset',
        label: 'Stdio Reset',
        command: 'npx',
        args: ['-y', 'old-mcp-server'],
        env: { API_KEY: 'old-secret' },
      });

      const seedConnected = () => {
        s.db
          .update(mcpConnector)
          .set({
            status: 'connected',
            statusReason: null,
            toolCount: 2,
            toolsJson: [{ name: 'old_tool_a' }, { name: 'old_tool_b' }],
            checkedAt: Date.now(),
          })
          .where(eq(mcpConnector.id, created.id))
          .run();
      };

      seedConnected();
      const labelOnly = updateMcpConnector(deps, s.team.id, created.id, { label: 'Renamed' });
      expect(labelOnly.targetChanged).toBe(false);
      expect(labelOnly.record.status).toBe('connected');
      expect(labelOnly.record.toolCount).toBe(2);

      const byCommand = updateMcpConnector(deps, s.team.id, created.id, { command: 'node' });
      expect(byCommand.targetChanged).toBe(true);
      expect(byCommand.record.status).toBe('unchecked');
      expect(byCommand.record.toolCount).toBeNull();
      expect(byCommand.record.checkedAt).toBeNull();
      expect(
        s.db
          .select({ toolsJson: mcpConnector.toolsJson })
          .from(mcpConnector)
          .where(eq(mcpConnector.id, created.id))
          .get()?.toolsJson,
      ).toBeNull();

      seedConnected();
      const byArgs = updateMcpConnector(deps, s.team.id, created.id, {
        args: ['new-mcp-server.js'],
      });
      expect(byArgs.targetChanged).toBe(true);
      expect(byArgs.record.status).toBe('unchecked');
      expect(byArgs.record.toolCount).toBeNull();

      seedConnected();
      const byEnv = updateMcpConnector(deps, s.team.id, created.id, {
        env: { API_KEY: 'new-secret' },
      });
      expect(byEnv.targetChanged).toBe(true);
      expect(byEnv.record.status).toBe('unchecked');
      expect(byEnv.record.toolCount).toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('preserves untouched stdio env secrets via keepEnvKeys on partial update and single-key removal (#5759)', () => {
    const s = bootServer();
    try {
      const deps = {
        db: s.db,
        box: s.secretBox,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      };

      const created = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'stdio-keep-env',
        label: 'Stdio Keep Env',
        command: 'npx',
        args: ['-y', '@acme/v1'],
        env: { API_KEY: 'secret-alpha', SECOND_KEY: 'secret-beta' },
      });

      const { record: afterPartial } = updateMcpConnector(deps, s.team.id, created.id, {
        env: { SECOND_KEY: 'updated-beta' },
        keepEnvKeys: ['API_KEY'],
      });
      expect(afterPartial.envKeys).toEqual(['API_KEY', 'SECOND_KEY']);
      const rowAfterPartial = s.db
        .select()
        .from(mcpConnector)
        .where(eq(mcpConnector.id, created.id))
        .get();
      expect(rowAfterPartial).toBeDefined();
      if (!rowAfterPartial) throw new Error('row missing');
      expect(openStdioEnv(deps, rowAfterPartial)).toEqual({
        API_KEY: 'secret-alpha',
        SECOND_KEY: 'updated-beta',
      });

      const { record: afterSingleDelete } = updateMcpConnector(deps, s.team.id, created.id, {
        keepEnvKeys: ['SECOND_KEY'],
      });
      expect(afterSingleDelete.envKeys).toEqual(['SECOND_KEY']);
      const rowAfterDelete = s.db
        .select()
        .from(mcpConnector)
        .where(eq(mcpConnector.id, created.id))
        .get();
      expect(rowAfterDelete).toBeDefined();
      if (!rowAfterDelete) throw new Error('row missing');
      expect(openStdioEnv(deps, rowAfterDelete)).toEqual({
        SECOND_KEY: 'updated-beta',
      });
    } finally {
      s.dispose();
    }
  });
});
