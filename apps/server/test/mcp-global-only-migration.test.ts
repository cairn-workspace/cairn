import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { migrationsBefore } from './helpers.js';

describe('MCP servers saved before every MCP became global', () => {
  it('turn project-scoped and runner-limited entries into global ones and drop the dead rows', () => {
    const dir = makeTestTempDir('mcp-global-only-');
    onTestFinished(() => {
      releaseTestTempDir(dir);
    });
    const path = join(dir, 'server.db');
    const source = new Database(path);
    source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
    migrateDatabase(
      drizzle(source, { schema }),
      source,
      migrationsBefore(dir, '0354_mcp_global_only'),
    );
    source.prepare("INSERT INTO team (id, name, createdAt) VALUES ('team-a', 'A', 1)").run();
    const insert = source.prepare(
      `INSERT INTO mcp_connector (id, teamId, slug, label, transport, url, command, args, scope, projectId, enabled, machineIds, origin, sourceMachineId, machineAvailability, headerNames, valuesCipher, status, createdAt, updatedAt)
       VALUES (@id, 'team-a', @slug, @slug, @transport, @url, @command, @args, @scope, @projectId, @enabled, @machineIds, @origin, @sourceMachineId, @machineAvailability, '[]', @valuesCipher, 'unchecked', @createdAt, 1)`,
    );
    const row = {
      transport: 'stdio',
      url: null,
      command: 'npx',
      args: '["-y","@browsermcp/mcp@latest"]',
      scope: 'global',
      projectId: null,
      enabled: 1,
      machineIds: null,
      origin: 'local',
      sourceMachineId: 'mac',
      machineAvailability: null,
      valuesCipher: null,
      createdAt: 1,
    };
    insert.run({ ...row, id: 'browsermcp', slug: 'browsermcp' });
    insert.run({ ...row, id: 'browsermcp-copy', slug: 'browsermcp-2', createdAt: 2 });
    insert.run({
      ...row,
      id: 'project-only',
      slug: 'project-only',
      command: 'uvx',
      args: '["mcp-server-git"]',
      scope: 'project',
      projectId: 'p-1',
    });
    insert.run({
      ...row,
      id: 'one-runner',
      slug: 'one-runner',
      command: '/Users/me/.local/bin/cua-driver',
      args: '["mcp"]',
      machineIds: '["mac"]',
      machineAvailability: '{"mac":{"available":true,"checkedAt":1}}',
    });
    insert.run({
      ...row,
      id: 'switched-off',
      slug: 'switched-off',
      command: 'ssh',
      args: '["macbook"]',
      enabled: 0,
    });
    insert.run({
      ...row,
      id: 'dead-import',
      slug: 'computer-use',
      command: './Codex Computer Use.app/Contents/MacOS/SkyComputerUseClient',
      args: '["mcp"]',
      machineAvailability: '{"mac":{"available":false,"reason":"command_not_found","checkedAt":1}}',
    });
    insert.run({
      ...row,
      id: 'same-command-own-env',
      slug: 'browsermcp-env',
      valuesCipher: 'sealed',
    });
    source.close();

    const { sqlite } = openDbWithHandle(path);
    try {
      const columns = (
        sqlite.prepare('PRAGMA table_info(mcp_connector)').all() as Array<{ name: string }>
      ).map((column) => column.name);
      expect(columns).not.toContain('scope');
      expect(columns).not.toContain('projectId');
      expect(columns).not.toContain('enabled');
      expect(columns).not.toContain('machineIds');
      expect(sqlite.prepare('SELECT id FROM mcp_connector ORDER BY id').all()).toEqual([
        { id: 'browsermcp' },
        { id: 'one-runner' },
        { id: 'project-only' },
        { id: 'same-command-own-env' },
      ]);
    } finally {
      sqlite.close();
    }
  });
});
