import type { MachineDiscoveredMcp } from '@cairn/shared';
import type { Hono } from 'hono';
import { expect, test } from 'vitest';
import { mcpConnector } from '../src/db/schema/machines.js';
import {
  connectorRow,
  stdioMcpServerSpecs,
  toConnectorRecord,
} from '../src/services/integrations/mcp-servers.js';
import { ingestMachineSyncReport } from '../src/services/integrations/skills-sync.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';
import { importLocalMcp } from './mcp-local-test-helper.js';

async function call(app: Hono, method: string, path: string, body?: unknown): Promise<Response> {
  return app.request(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const HOST_ENTRIES: MachineDiscoveredMcp[] = [
  {
    name: 'browsermcp',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', '@browsermcp/mcp@latest'],
    harness: 'claude',
    configPath: '/home/u/.claude.json',
  },
  {
    name: 'browsermcp-mac',
    transport: 'stdio',
    command: 'ssh',
    args: ['-T', '-o', 'BatchMode=yes', 'macbook', "bash -c 'npx -y @browsermcp/mcp@2.5.0'"],
    harness: 'claude',
    configPath: '/home/u/.claude.json',
  },
];

function syncPass(s: TestServer, machineId: string): void {
  ingestMachineSyncReport(
    { db: s.db, box: s.secretBox, skillsDir: s.skillsDir },
    { id: machineId, teamId: s.team.id },
    { discoveredMcpServers: HOST_ENTRIES },
  );
}

async function added(s: TestServer): Promise<string[]> {
  const rows = (await (
    await call(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors`)
  ).json()) as Array<{ slug: string }>;
  return rows.map((row) => row.slug).sort();
}

async function found(
  s: TestServer,
): Promise<Array<{ key: string; name: string; importable: boolean }>> {
  return (await (
    await call(s.app, 'GET', `/api/teams/${s.team.id}/mcp-connectors/local`)
  ).json()) as Array<{ key: string; name: string; importable: boolean }>;
}

test('a host entry waits in 本机配置 until imported, and a deleted MCP stays deleted after the next sync', async () => {
  const s = bootServer();
  try {
    const runner = insertMachine(s, { name: 'tw-dev' });
    syncPass(s, runner);

    expect(await added(s)).toEqual([]);
    const waiting = await found(s);
    expect(waiting.map((entry) => [entry.name, entry.importable])).toEqual([
      ['browsermcp', true],
      ['browsermcp-mac', false],
    ]);

    const deps = { db: s.db, box: s.secretBox };
    const browsermcp = waiting.find((entry) => entry.name === 'browsermcp');
    const importedId = importLocalMcp(deps, s.team.id, browsermcp?.key ?? '');
    const record = toConnectorRecord(deps, connectorRow(deps, s.team.id, importedId));
    expect(record).toMatchObject({ slug: 'browsermcp', sourceMachineId: runner });
    expect((await found(s)).map((entry) => entry.name)).toEqual(['browsermcp-mac']);

    const hostOnly = waiting.find((entry) => entry.name === 'browsermcp-mac');
    expect(() => importLocalMcp(deps, s.team.id, hostOnly?.key ?? '')).toThrow();

    const deleted = await call(
      s.app,
      'DELETE',
      `/api/teams/${s.team.id}/mcp-connectors/${record.id}`,
    );
    expect(deleted.status).toBe(204);
    syncPass(s, runner);
    syncPass(s, runner);

    expect(await added(s)).toEqual([]);
    expect((await found(s)).map((entry) => entry.name)).toEqual(['browsermcp', 'browsermcp-mac']);
  } finally {
    s.dispose();
  }
});

test('filters out local cua-driver discovery and omits legacy cua-driver rows from stdioMcpServerSpecs', async () => {
  const s = bootServer();
  try {
    const runner = insertMachine(s, { name: 'tw-dev' });
    ingestMachineSyncReport(
      { db: s.db, box: s.secretBox, skillsDir: s.skillsDir },
      { id: runner, teamId: s.team.id },
      {
        discoveredMcpServers: [
          {
            name: 'cua-driver',
            transport: 'stdio',
            command: '/Users/u/.local/bin/cua-driver',
            args: ['mcp'],
            harness: 'claude',
            configPath: '/home/u/.claude.json',
          },
          ...HOST_ENTRIES,
        ],
      },
    );
    const waiting = await found(s);
    expect(waiting.map((entry) => entry.name)).toEqual(['browsermcp', 'browsermcp-mac']);

    const now = Date.now();
    s.db
      .insert(mcpConnector)
      .values({
        id: 'legacy-cua',
        teamId: s.team.id,
        slug: 'cua-driver',
        label: 'cua-driver',
        catalogId: null,
        transport: 'stdio',
        url: null,
        command: 'cua-driver',
        args: ['mcp'],
        origin: 'local',
        sourceHarness: 'claude',
        sourceMachineId: runner,
        machineAvailability: null,
        headerNames: [],
        valuesCipher: null,
        authKind: 'none',
        status: 'connected',
        statusReason: null,
        toolCount: 63,
        checkedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();
    expect(stdioMcpServerSpecs({ db: s.db, box: s.secretBox }, s.team.id, null)).toEqual([]);
  } finally {
    s.dispose();
  }
});

test('removed unused MCP local import and parse-paste HTTP routes return 404', async () => {
  const s = bootServer();
  try {
    const localImport = await call(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/mcp-connectors/local/import`,
      {
        key: 'browsermcp',
      },
    );
    expect(localImport.status).toBe(404);
    const parsePaste = await call(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/mcp-servers/parse-paste`,
      {
        input: 'https://mcp.linear.app/mcp',
      },
    );
    expect(parsePaste.status).toBe(404);
  } finally {
    s.dispose();
  }
});
