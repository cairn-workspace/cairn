import { utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mcpServerRecordSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Hono } from 'hono';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openMemoryDb } from '../src/db/client.js';
import { agentMemory, machine, mcpConnector, project } from '../src/db/schema.js';
import {
  createMcpConnector,
  deleteMcpConnector,
  listMcpServers,
  openConnectorHeaders,
  openStdioEnv,
  readClaudeMcpServers,
  stdioMcpServerSpecs,
  stepConnectorEndpoints,
  updateMcpConnector,
} from '../src/services/integrations/mcp-servers.js';
import { bootServer, type TestServer } from './helpers.js';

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

function configPath(content?: unknown): string {
  const dir = makeTestTempDir('cairn-mcp-cfg-');
  const p = join(dir, 'claude.json');
  if (content !== undefined) {
    writeFileSync(p, typeof content === 'string' ? content : JSON.stringify(content), 'utf8');
  }
  return p;
}

const MIXED = {
  mcpServers: {
    demo: { url: 'https://example.invalid/mcp', headers: { Authorization: 'Bearer s3cret' } },
    local: { command: 'npx', args: ['-y', 'mcp-browser'], env: { API_KEY: 'k3y!' } },
    broken: { nope: true },
    alsoBroken: { command: 42 },
  },
};

describe('readClaudeMcpServers -- config read seam (spec 13: bad = empty set, does not blow up)', () => {
  test('file missing = empty set (no throw)', () => {
    expect(readClaudeMcpServers(configPath()).records).toEqual([]);
  });

  test('bad JSON = empty set (file-level parse failure does not blow up the server, premortem guardrail one)', () => {
    expect(readClaudeMcpServers(configPath('{ "mcpServers": oops')).records).toEqual([]);
  });

  test('no mcpServers key = empty set', () => {
    expect(readClaudeMcpServers(configPath({ projects: {} })).records).toEqual([]);
  });

  test('mcpServers not an object = empty set', () => {
    expect(readClaudeMcpServers(configPath({ mcpServers: 'nope' })).records).toEqual([]);
    expect(readClaudeMcpServers(configPath({ mcpServers: [{ url: 'x' }] })).records).toEqual([]);
  });

  test('http+stdio mix normal; a single bad entry skipped without hurting the rest', () => {
    const { records } = readClaudeMcpServers(configPath(MIXED));
    expect(records.map((r) => r.slug)).toEqual(['demo', 'local']);
    expect(records[0]).toMatchObject({
      transport: 'http',
      url: 'https://example.invalid/mcp',
      hasCredential: true,
      credentialKeys: ['Authorization'],
    });
    expect(records[1]).toMatchObject({
      transport: 'stdio',
      url: 'npx',
      hasCredential: true,
      credentialKeys: ['API_KEY'],
    });
  });

  test('security invariant: env/headers secret values never leave the read seam (spec 13 credential surface narrowed)', () => {
    const raw = JSON.stringify(readClaudeMcpServers(configPath(MIXED)));
    expect(raw).not.toContain('s3cret');
    expect(raw).not.toContain('k3y!');
  });

  test('slug = key lowercased; label = original key; lowercase name collision first-wins', () => {
    const { records } = readClaudeMcpServers(
      configPath({ mcpServers: { Playwright: { command: 'pw' }, playwright: { command: 'pw2' } } }),
    );
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ label: 'Playwright', slug: 'playwright', url: 'pw' });
  });

  test('empty env / empty headers = hasCredential false, credentialKeys empty', () => {
    const { records } = readClaudeMcpServers(
      configPath({
        mcpServers: { a: { command: 'x', env: {} }, b: { url: 'https://u', headers: {} } },
      }),
    );
    expect(records.map((r) => r.hasCredential)).toEqual([false, false]);
    expect(records.map((r) => r.credentialKeys)).toEqual([[], []]);
  });

  test('http entry url drops query, fragment and userinfo before it leaves the read seam (issue 5173)', () => {
    const { records } = readClaudeMcpServers(
      configPath({
        mcpServers: {
          remote: {
            url: 'https://u5er:p4ss@example.invalid/mcp?token=url-s3cret&ok=1#frag',
            headers: { 'x-key': 'hdr-s3cret' },
          },
          opaque: { url: 'not a url?token=q-s3cret' },
        },
      }),
    );
    expect(records.map((r) => r.url)).toEqual(['https://example.invalid/mcp', 'not a url']);
    const raw = JSON.stringify(records);
    for (const secret of ['u5er', 'p4ss', 'url-s3cret', 'q-s3cret', 'hdr-s3cret', 'frag'])
      expect(raw).not.toContain(secret);
  });
});

describe('listMcpServers -- wire record projection (shape-preserving = web zero learning cost)', () => {
  test('record passes mcpServerRecordSchema; teamId = input placeholder; timestamp = file mtime; id = slug', () => {
    const p = configPath(MIXED);
    const stamp = new Date('2026-09-01T00:00:00Z');
    utimesSync(p, stamp, stamp);
    const rows = listMcpServers({ mcpConfigPath: p, db: openMemoryDb() }, 'team-1');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(mcpServerRecordSchema.parse(row).slug).toBe(row.slug);
    }
    expect(rows[0]).toMatchObject({
      teamId: 'team-1',
      id: 'demo',
      label: 'demo',
      createdAt: stamp.getTime(),
      updatedAt: stamp.getTime(),
    });
    expect(
      listMcpServers({ mcpConfigPath: p, db: openMemoryDb() }, 'team-other').map((r) => r.teamId),
    ).toEqual(['team-other', 'team-other']);
  });

  test('projection surface never shows secret values (even a future bug gets no chance to carry them on the wire)', () => {
    const raw = JSON.stringify(
      listMcpServers({ mcpConfigPath: configPath(MIXED), db: openMemoryDb() }, 'team-1'),
    );
    expect(raw).not.toContain('s3cret');
    expect(raw).not.toContain('k3y!');
  });
});

describe('REST surface: GET re-sourced, management write surface deleted (spec 13 delete surface)', () => {
  test('GET /api/teams/{id}/mcp-servers = config projection; response never contains env/headers values', async () => {
    const s = bootServer({ mcpConfigPath: configPath(MIXED) });
    const res = await call(s.app, 'GET', `/api/teams/${s.team.id}/mcp-servers`);
    expect(res.status).toBe(200);
    const rows = mcpServerRecordSchema.array().parse(await res.json());
    expect(rows.map((r) => r.slug)).toEqual(['demo', 'local']);
    const raw = JSON.stringify(rows);
    expect(raw).not.toContain('s3cret');
    expect(raw).not.toContain('k3y!');
    s.dispose();
  });

  test('GET lists connectors after local entries with source and status, names only, URL without query', async () => {
    const s = bootServer({ mcpConfigPath: configPath(MIXED) });
    s.db
      .insert(mcpConnector)
      .values({
        id: 'conn-linear',
        teamId: s.team.id,
        slug: 'linear',
        label: 'Linear',
        catalogId: null,
        url: 'https://mcp.linear.example/mcp?token=q-s3cret',
        headerNames: ['Authorization'],
        valuesCipher: s.secretBox.seal(JSON.stringify({ Authorization: 'Bearer h-s3cret' })),
        authKind: 'static',
        oauthMeta: null,
        oauthCipher: null,
        status: 'needs_auth',
        statusReason: null,
        toolCount: null,
        checkedAt: null,
        authRevision: 1,
        tokenGeneration: 0,
        createdAt: 5,
        updatedAt: 6,
      })
      .run();
    const res = await call(s.app, 'GET', `/api/teams/${s.team.id}/mcp-servers`);
    const rows = mcpServerRecordSchema.array().parse(await res.json());
    expect(rows.map((r) => [r.slug, r.source, r.status])).toEqual([
      ['demo', 'local', null],
      ['local', 'local', null],
      ['linear', 'connector', 'needs_auth'],
    ]);
    expect(rows[2]).toMatchObject({
      id: 'conn-linear',
      transport: 'http',
      url: 'https://mcp.linear.example/mcp',
      hasCredential: true,
      credentialKeys: ['Authorization'],
    });
    expect(JSON.stringify(rows)).not.toContain('s3cret');
    s.dispose();
  });

  test('GET trims a credential-bearing local entry url to origin + pathname (issue 5173 negative control)', async () => {
    const s = bootServer({
      mcpConfigPath: configPath({
        mcpServers: {
          remote: { url: 'https://u5er:p4ss@example.invalid/mcp?token=url-s3cret#frag' },
        },
      }),
    });
    const res = await call(s.app, 'GET', `/api/teams/${s.team.id}/mcp-servers`);
    expect(res.status).toBe(200);
    const rows = mcpServerRecordSchema.array().parse(await res.json());
    expect(rows.map((r) => r.url)).toEqual(['https://example.invalid/mcp']);
    const raw = JSON.stringify(rows);
    for (const secret of ['u5er', 'p4ss', 'url-s3cret', 'frag']) expect(raw).not.toContain(secret);
    s.dispose();
  });

  test('GET unknown team = 404 {error}', async () => {
    const s = bootServer({ mcpConfigPath: configPath(MIXED) });
    const res = await call(s.app, 'GET', '/api/teams/nope/mcp-servers');
    expect(res.status).toBe(404);
    expect(Object.keys((await res.json()) as Record<string, unknown>)).toEqual(['error']);
    s.dispose();
  });

  test('POST / PATCH / DELETE management write surface already deleted = 404', async () => {
    const s = bootServer({ mcpConfigPath: configPath(MIXED) });
    const base = `/api/teams/${s.team.id}/mcp-servers`;
    const post = await call(s.app, 'POST', base, {
      body: { label: 'x', slug: 'x', transport: 'http', url: 'https://u' },
    });
    expect(post.status).toBe(404);
    expect((await call(s.app, 'PATCH', `${base}/demo`, { body: { label: 'y' } })).status).toBe(404);
    expect((await call(s.app, 'DELETE', `${base}/demo`)).status).toBe(404);
    s.dispose();
  });
});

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

describe('mcp server list service: data source = local config (spec 13 re-source)', () => {
  test('returns config projection rows {id,label,slug,transport,url}; secret values stay out of the tool surface', async () => {
    const p = configPath(MIXED);
    const s = bootServer({ mcpConfigPath: p });
    const rows = listMcpServers({ db: s.db, mcpConfigPath: p }, s.team.id);
    const text = JSON.stringify(rows);
    expect(rows.map((r) => r.slug)).toEqual(['demo', 'local']);
    expect(rows[0]).toMatchObject({ transport: 'http', url: 'https://example.invalid/mcp' });
    expect(rows[1]).toMatchObject({ transport: 'stdio', url: 'npx' });
    expect(text).not.toContain('s3cret');
    expect(text).not.toContain('k3y!');
    s.dispose();
  });

  test('a credential in the local entry url stays out of the tool output (issue 5173 negative control)', async () => {
    const p = configPath({
      mcpServers: {
        remote: { url: 'https://u5er:p4ss@example.invalid/mcp?token=url-s3cret#frag' },
      },
    });
    const s = bootServer({ mcpConfigPath: p });
    const rows = listMcpServers({ db: s.db, mcpConfigPath: p }, s.team.id);
    const text = JSON.stringify(rows);
    expect(rows.map((r) => r.url)).toEqual(['https://example.invalid/mcp']);
    for (const secret of ['u5er', 'p4ss', 'url-s3cret', 'frag']) expect(text).not.toContain(secret);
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
  test('createMcpConnector persists stdio config and keeps env secret', async () => {
    const dir = makeTestTempDir('cairn-mcp-stdio-');
    const mcpConfigPath = join(dir, 'claude.json');
    writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }), 'utf8');
    const s = bootServer({ mcpConfigPath });
    try {
      const rec = createMcpConnector(
        {
          db: s.db,
          box: s.secretBox,
          mcpConfigPath,
          fetch: globalThis.fetch,
          oauthFetch: globalThis.fetch,
          oauthState: { registrations: new Map(), refreshes: new Map() },
        },
        s.team.id,
        {
          kind: 'stdio',
          slug: 'mytool',
          label: 'My Tool',
          command: 'npx',
          args: ['-y', '@acme/mcp'],
          env: { API_KEY: 'super-secret' },
        },
      );
      expect(rec.transport).toBe('stdio');
      expect(rec.slug).toBe('mytool');
      expect(rec.command).toBe('npx');
      expect(rec.args).toEqual(['-y', '@acme/mcp']);
      expect(rec.headerNames).toEqual(['API_KEY']);
      expect(JSON.stringify(rec)).not.toContain('super-secret');

      const listed = listMcpServers({ mcpConfigPath, db: s.db }, s.team.id);
      const stdio = listed.find((r) => r.slug === 'mytool');
      expect(stdio?.transport).toBe('stdio');
      expect(stdio?.hasCredential).toBe(true);
      expect(stdio?.credentialKeys).toEqual(['API_KEY']);
      expect(stdio?.url).toBe('npx');
    } finally {
      s.dispose();
    }
  });
});

test('stdioMcpServerSpecs returns command/args/env for worker dispatch', async () => {
  const dir = makeTestTempDir('cairn-mcp-stdio-spec-');
  const mcpConfigPath = join(dir, 'claude.json');
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  const s = bootServer({ mcpConfigPath });
  try {
    createMcpConnector(
      {
        db: s.db,
        box: s.secretBox,
        mcpConfigPath,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      },
      s.team.id,
      {
        kind: 'stdio',
        slug: 'runner-tool',
        label: 'Runner Tool',
        command: 'npx',
        args: ['-y', '@acme/mcp'],
        env: { TOKEN: 'sekret' },
      },
    );
    const specs = stdioMcpServerSpecs({ db: s.db, box: s.secretBox }, s.team.id);
    expect(specs).toEqual([
      { slug: 'runner-tool', command: 'npx', args: ['-y', '@acme/mcp'], env: { TOKEN: 'sekret' } },
    ]);
    // secret is present in spec (for runner) but was not leaked in the record
    const listed = listMcpServers({ mcpConfigPath, db: s.db }, s.team.id);
    expect(JSON.stringify(listed)).not.toContain('sekret');
  } finally {
    s.dispose();
  }
});

test('stdioMcpServerSpecs skips disabled and disallowed-launcher rows without aborting valid connectors', async () => {
  const dir = makeTestTempDir('cairn-mcp-stdio-skip-');
  const mcpConfigPath = join(dir, 'claude.json');
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  const s = bootServer({ mcpConfigPath });
  try {
    const deps = {
      db: s.db,
      box: s.secretBox,
      mcpConfigPath,
      fetch: globalThis.fetch,
      oauthFetch: globalThis.fetch,
      oauthState: { registrations: new Map(), refreshes: new Map() },
    };
    createMcpConnector(deps, s.team.id, {
      kind: 'stdio',
      slug: 'allowed-tool',
      label: 'Allowed Tool',
      command: 'npx',
      args: ['-y', '@acme/allowed'],
    });
    const disabled = createMcpConnector(deps, s.team.id, {
      kind: 'stdio',
      slug: 'disabled-tool',
      label: 'Disabled Tool',
      command: 'node',
      args: ['server.js'],
    });
    updateMcpConnector(deps, s.team.id, disabled.id, { enabled: false });
    const now = Date.now();
    s.db
      .insert(mcpConnector)
      .values({
        id: 'legacy-ssh-mcp',
        teamId: s.team.id,
        slug: 'browsermcp-mac',
        label: 'browsermcp-mac',
        catalogId: null,
        transport: 'stdio',
        url: null,
        command: 'ssh',
        args: ['-T', 'macbook', 'npx @browsermcp/mcp'],
        scope: 'global',
        projectId: null,
        enabled: true,
        machineIds: null,
        origin: 'local',
        sourceHarness: 'claude',
        sourceMachineId: null,
        machineAvailability: null,
        headerNames: [],
        valuesCipher: null,
        authKind: 'none',
        status: 'unchecked',
        statusReason: null,
        toolCount: null,
        checkedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const specs = stdioMcpServerSpecs({ db: s.db, box: s.secretBox }, s.team.id);
    expect(specs).toEqual([
      { slug: 'allowed-tool', command: 'npx', args: ['-y', '@acme/allowed'], env: {} },
    ]);
  } finally {
    s.dispose();
  }
});

test('stepConnectorEndpoints ignores disabled HTTP connectors', async () => {
  const dir = makeTestTempDir('cairn-mcp-http-disabled-');
  const mcpConfigPath = join(dir, 'claude.json');
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  const s = bootServer({ mcpConfigPath });
  try {
    const now = Date.now();
    s.db
      .insert(mcpConnector)
      .values({
        id: 'http-disabled-1',
        teamId: s.team.id,
        slug: 'disabled-remote',
        label: 'Disabled Remote',
        catalogId: null,
        transport: 'http',
        url: 'https://mcp.example.com/sse',
        command: null,
        args: null,
        scope: 'global',
        projectId: null,
        enabled: false,
        machineIds: null,
        origin: 'cairn',
        sourceHarness: null,
        sourceMachineId: null,
        machineAvailability: null,
        headerNames: [],
        valuesCipher: null,
        authKind: 'none',
        status: 'connected',
        statusReason: null,
        toolCount: null,
        checkedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const granted = await stepConnectorEndpoints(
      {
        db: s.db,
        box: s.secretBox,
        mcpConfigPath,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      },
      s.team.id,
      ['disabled-remote'],
    );
    expect(granted).toEqual({ withheldMcp: ['disabled-remote'] });
  } finally {
    s.dispose();
  }
});

test('stdioMcpServerSpecs filters connectors by machineIds and machineAvailability when machineId is provided', async () => {
  const dir = makeTestTempDir('cairn-mcp-stdio-machine-');
  const mcpConfigPath = join(dir, 'claude.json');
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  const s = bootServer({ mcpConfigPath });
  try {
    const now = Date.now();
    s.db
      .insert(mcpConnector)
      .values([
        {
          id: 'mac-only-1',
          teamId: s.team.id,
          slug: 'iphone-use',
          label: 'iphone-use',
          catalogId: null,
          transport: 'stdio',
          url: null,
          command: 'python3',
          args: ['/Users/test-user/iphone_use.py'],
          scope: 'global',
          projectId: null,
          enabled: true,
          machineIds: ['machine-mac'],
          origin: 'local',
          sourceHarness: 'codex',
          sourceMachineId: 'machine-mac',
          machineAvailability: null,
          headerNames: [],
          valuesCipher: null,
          authKind: 'none',
          status: 'unchecked',
          statusReason: null,
          toolCount: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'linux-unavail-1',
          teamId: s.team.id,
          slug: 'missing-on-linux',
          label: 'missing-on-linux',
          catalogId: null,
          transport: 'stdio',
          url: null,
          command: 'node',
          args: ['/missing.js'],
          scope: 'global',
          projectId: null,
          enabled: true,
          machineIds: null,
          origin: 'local',
          sourceHarness: 'pi',
          sourceMachineId: 'machine-mac',
          machineAvailability: {
            'machine-linux': { available: false, reason: 'command_not_found', checkedAt: now },
            'machine-mac': { available: true, reason: null, checkedAt: now },
          },
          headerNames: [],
          valuesCipher: null,
          authKind: 'none',
          status: 'unchecked',
          statusReason: null,
          toolCount: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'linux-ok-1',
          teamId: s.team.id,
          slug: 'linux-tool',
          label: 'linux-tool',
          catalogId: null,
          transport: 'stdio',
          url: null,
          command: 'npx',
          args: ['-y', '@acme/linux-tool'],
          scope: 'global',
          projectId: null,
          enabled: true,
          machineIds: ['machine-linux'],
          origin: 'local',
          sourceHarness: 'pi',
          sourceMachineId: 'machine-linux',
          machineAvailability: {
            'machine-linux': { available: true, reason: null, checkedAt: now },
          },
          headerNames: [],
          valuesCipher: null,
          authKind: 'none',
          status: 'unchecked',
          statusReason: null,
          toolCount: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        },
        {
          id: 'global-all-1',
          teamId: s.team.id,
          slug: 'global-tool',
          label: 'global-tool',
          catalogId: null,
          transport: 'stdio',
          url: null,
          command: 'npx',
          args: ['-y', '@acme/global-tool'],
          scope: 'global',
          projectId: null,
          enabled: true,
          machineIds: [],
          origin: 'cairn',
          sourceHarness: null,
          sourceMachineId: null,
          machineAvailability: null,
          headerNames: [],
          valuesCipher: null,
          authKind: 'none',
          status: 'unchecked',
          statusReason: null,
          toolCount: null,
          checkedAt: null,
          createdAt: now,
          updatedAt: now,
        },
      ])
      .run();

    const linuxSpecs = stdioMcpServerSpecs(
      { db: s.db, box: s.secretBox },
      s.team.id,
      'machine-linux',
    );
    expect(linuxSpecs.map((spec) => spec.slug)).toEqual(['global-tool', 'linux-tool']);
  } finally {
    s.dispose();
  }
});

test('stepConnectorEndpoints delivers enabled connected HTTP connectors and withholds needs_auth and revoked ones', async () => {
  const dir = makeTestTempDir('cairn-mcp-http-deliver-');
  const mcpConfigPath = join(dir, 'claude.json');
  writeFileSync(mcpConfigPath, JSON.stringify({ mcpServers: {} }), 'utf8');
  const s = bootServer({ mcpConfigPath });
  try {
    const now = Date.now();
    const baseRow = {
      teamId: s.team.id,
      catalogId: null,
      transport: 'http' as const,
      command: null,
      args: null,
      scope: 'global' as const,
      projectId: null,
      enabled: true,
      machineIds: null,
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

    const granted = await stepConnectorEndpoints(
      {
        db: s.db,
        box: s.secretBox,
        mcpConfigPath,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      },
      s.team.id,
      ['ready-remote', 'needs-auth-remote', 'revoked-remote'],
    );
    expect(granted.mcpConnectors).toEqual([
      {
        slug: 'ready-remote',
        transport: 'http',
        url: 'https://mcp.example.com/ready',
        headers: {},
      },
    ]);
    expect(granted.withheldMcp).toEqual(['needs-auth-remote', 'revoked-remote']);
  } finally {
    s.dispose();
  }
});

describe('MCP connector stdio/http CRUD, scope/projectId/machineIds, and secret isolation', () => {
  test('separates stdio envKeys from http headerNames and isolates openStdioEnv/openConnectorHeaders', () => {
    const mcpConfigPath = configPath();
    const s = bootServer({ mcpConfigPath });
    try {
      const deps = {
        db: s.db,
        box: s.secretBox,
        mcpConfigPath,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      };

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
      expect(httpRec.enabled).toBe(true);

      const stdioRow = s.db
        .select()
        .from(mcpConnector)
        .where(eq(mcpConnector.id, stdioRec.id))
        .get();
      const httpRow = s.db.select().from(mcpConnector).where(eq(mcpConnector.id, httpRec.id)).get();
      expect(stdioRow).toBeDefined();
      expect(httpRow).toBeDefined();
      if (!stdioRow || !httpRow) throw new Error('rows missing');

      expect(openStdioEnv(deps, stdioRow)).toEqual({ SECRET_KEY: 'val-1' });
      expect(openStdioEnv(deps, { ...stdioRow, valuesCipher: null })).toEqual({});
      expect(openConnectorHeaders(deps, stdioRow)).toEqual({});
      expect(openConnectorHeaders(deps, httpRow)).toEqual({ 'x-api-key': 'hdr-1' });
    } finally {
      s.dispose();
    }
  });

  test('enforces scope/projectId on stdio and http create and preserves fields across partial updates', () => {
    const mcpConfigPath = configPath();
    const s = bootServer({ mcpConfigPath });
    try {
      const deps = {
        db: s.db,
        box: s.secretBox,
        mcpConfigPath,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      };

      s.db
        .insert(machine)
        .values([
          { id: 'm-1', teamId: s.team.id, name: 'Machine 1', online: true },
          { id: 'm-2', teamId: s.team.id, name: 'Machine 2', online: true },
        ])
        .run();

      s.db
        .insert(project)
        .values([
          {
            id: 'proj-1',
            teamId: s.team.id,
            name: 'Project 1',
            repoKind: 'local',
            baseBranch: 'main',
          },
          {
            id: 'proj-2',
            teamId: s.team.id,
            name: 'Project 2',
            repoKind: 'local',
            baseBranch: 'main',
          },
          {
            id: 'proj-3',
            teamId: s.team.id,
            name: 'Project 3',
            repoKind: 'local',
            baseBranch: 'main',
          },
          {
            id: 'proj-9',
            teamId: s.team.id,
            name: 'Project 9',
            repoKind: 'local',
            baseBranch: 'main',
          },
        ])
        .run();

      const stdioProject = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'stdio-proj',
        label: 'Stdio Proj',
        command: 'npx',
        args: ['-y', '@acme/p'],
        scope: 'project',
        projectId: 'proj-1',
        machineIds: ['m-1'],
      });
      expect(stdioProject.scope).toBe('project');
      expect(stdioProject.projectId).toBe('proj-1');
      expect(stdioProject.machineIds).toEqual(['m-1']);

      const stdioGlobal = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'stdio-glob',
        label: 'Stdio Glob',
        command: 'npx',
        args: [],
        scope: 'global',
        projectId: 'ignored-proj',
      });
      expect(stdioGlobal.scope).toBe('global');
      expect(stdioGlobal.projectId).toBeNull();

      const httpProject = createMcpConnector(deps, s.team.id, {
        kind: 'custom',
        slug: 'http-proj',
        label: 'Http Proj',
        url: 'https://mcp.example.com/proj',
        scope: 'project',
        projectId: 'proj-2',
      });
      expect(httpProject.projectId).toBe('proj-2');

      const httpGlobal = createMcpConnector(deps, s.team.id, {
        kind: 'custom',
        slug: 'http-glob',
        label: 'Http Glob',
        url: 'https://mcp.example.com/glob',
        scope: 'global',
        projectId: 'ignored-proj',
      });
      expect(httpGlobal.projectId).toBeNull();

      const { record: renamed } = updateMcpConnector(deps, s.team.id, stdioProject.id, {
        label: 'Stdio Proj Renamed',
      });
      expect(renamed.label).toBe('Stdio Proj Renamed');
      expect(renamed.scope).toBe('project');
      expect(renamed.projectId).toBe('proj-1');
      expect(renamed.machineIds).toEqual(['m-1']);

      const { record: reProject } = updateMcpConnector(deps, s.team.id, stdioProject.id, {
        projectId: 'proj-9',
        machineIds: ['m-1', 'm-2'],
      });
      expect(reProject.projectId).toBe('proj-9');
      expect(reProject.machineIds).toEqual(['m-1', 'm-2']);

      const { record: toGlobal } = updateMcpConnector(deps, s.team.id, stdioProject.id, {
        scope: 'global',
      });
      expect(toGlobal.scope).toBe('global');
      expect(toGlobal.projectId).toBeNull();

      const { record: backToProject } = updateMcpConnector(deps, s.team.id, stdioProject.id, {
        scope: 'project',
        projectId: 'proj-3',
      });
      expect(backToProject.scope).toBe('project');
      expect(backToProject.projectId).toBe('proj-3');
    } finally {
      s.dispose();
    }
  });

  test('updates stdio command, args, and env while keeping existing env on non-env patches', () => {
    const mcpConfigPath = configPath();
    const s = bootServer({ mcpConfigPath });
    try {
      const deps = {
        db: s.db,
        box: s.secretBox,
        mcpConfigPath,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      };

      const created = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'stdio-edit',
        label: 'Stdio Edit',
        command: 'npx',
        args: ['-y', '@acme/v1'],
        env: { OLD_KEY: 'old-val' },
      });

      const { record: afterCmd } = updateMcpConnector(deps, s.team.id, created.id, {
        command: 'node',
      });
      expect(afterCmd.command).toBe('node');
      expect(afterCmd.args).toEqual(['-y', '@acme/v1']);
      expect(afterCmd.envKeys).toEqual(['OLD_KEY']);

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
      expect(row).toBeDefined();
      if (!row) throw new Error('row missing');
      expect(openStdioEnv(deps, row)).toEqual({ NEW_KEY: 'new-val' });
    } finally {
      s.dispose();
    }
  });

  test('rejects scope=project without projectId and blocks writes on archived projects (#5488)', () => {
    const mcpConfigPath = configPath({});
    const s = bootServer({ mcpConfigPath });
    try {
      const deps = {
        db: s.db,
        box: s.secretBox,
        mcpConfigPath,
        fetch: globalThis.fetch,
        oauthFetch: globalThis.fetch,
        oauthState: { registrations: new Map(), refreshes: new Map() },
      };

      expect(() =>
        createMcpConnector(deps, s.team.id, {
          kind: 'stdio',
          slug: 'missing-proj-stdio',
          label: 'Missing Proj Stdio',
          command: 'npx',
          args: ['-y', '@acme/mcp'],
          scope: 'project',
        }),
      ).toThrow(/projectId is required/);

      expect(() =>
        createMcpConnector(deps, s.team.id, {
          kind: 'custom',
          slug: 'missing-proj-http',
          label: 'Missing Proj Http',
          url: 'https://mcp.example.com/sse',
          scope: 'project',
        }),
      ).toThrow(/projectId is required/);

      const globalConnector = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'global-to-proj',
        label: 'Global To Proj',
        command: 'npx',
        args: ['-y', '@acme/mcp'],
        scope: 'global',
      });

      expect(() =>
        updateMcpConnector(deps, s.team.id, globalConnector.id, {
          scope: 'project',
        }),
      ).toThrow(/projectId is required/);

      const now = Date.now();
      const archivedProjectId = 'proj-archived-5488';
      s.db
        .insert(project)
        .values({
          id: archivedProjectId,
          teamId: s.team.id,
          name: 'Archived MCP Project',
        })
        .run();

      const bound = createMcpConnector(deps, s.team.id, {
        kind: 'stdio',
        slug: 'bound-to-proj',
        label: 'Bound To Proj',
        command: 'npx',
        args: ['-y', '@acme/mcp'],
        scope: 'project',
        projectId: archivedProjectId,
      });

      s.db
        .update(project)
        .set({ archivedAt: now + 10 })
        .where(eq(project.id, archivedProjectId))
        .run();

      expect(() =>
        createMcpConnector(deps, s.team.id, {
          kind: 'stdio',
          slug: 'new-on-archived',
          label: 'New On Archived',
          command: 'npx',
          args: ['-y', '@acme/mcp'],
          scope: 'project',
          projectId: archivedProjectId,
        }),
      ).toThrow(/archived/);

      expect(() =>
        updateMcpConnector(deps, s.team.id, bound.id, {
          label: 'Renamed On Archived',
        }),
      ).toThrow(/archived/);

      expect(() =>
        updateMcpConnector(deps, s.team.id, globalConnector.id, {
          scope: 'project',
          projectId: archivedProjectId,
        }),
      ).toThrow(/archived/);

      expect(() => deleteMcpConnector(deps, s.team.id, bound.id)).toThrow(/archived/);
    } finally {
      s.dispose();
    }
  });
});
