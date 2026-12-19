import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, it, onTestFinished } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { migrationsBefore } from './helpers.js';

describe('the Devin key a team pasted before 12-15', () => {
  it('is deleted on upgrade, and the team keeps its other providers', () => {
    const dir = makeTestTempDir('retire-team-devin-key-');
    onTestFinished(() => {
      releaseTestTempDir(dir);
    });
    const path = join(dir, 'server.db');
    const source = new Database(path);
    source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
    migrateDatabase(
      drizzle(source, { schema }),
      source,
      migrationsBefore(dir, '0351_retire_team_devin_key'),
    );
    source.prepare("INSERT INTO team (id, name, createdAt) VALUES ('team-a', 'A', 1)").run();
    const insert = source.prepare(
      "INSERT INTO provider (id, teamId, providerId, label, baseUrl, api, compat, apiKeyCipher, createdBy, createdAt, updatedAt) VALUES (?, 'team-a', ?, ?, 'https://example.test/v1', 'openai-completions', '{}', 'sealed', 'owner', 1, 1)",
    );
    insert.run('prov-devin', 'devin', 'Devin subscription');
    insert.run('prov-relay', 'opencode-go', 'OpenCode Go');
    source.close();

    const { sqlite } = openDbWithHandle(path);
    try {
      expect(sqlite.prepare('SELECT id FROM provider ORDER BY id').all()).toEqual([
        { id: 'prov-relay' },
      ]);
    } finally {
      sqlite.close();
    }
  });
});
