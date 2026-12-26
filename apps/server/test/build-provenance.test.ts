import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import {
  MIGRATIONS_FOLDER,
  migrateDatabase,
  registerStepWriterGeneration,
} from '../src/db/client.js';

describe('#1513 build provenance and human feedback', () => {
  test('upgrades an existing build without losing its data', () => {
    const dir = makeTestTempDir('cairn-provenance-migration-');
    const sqlite = new Database(':memory:');
    try {
      mkdirSync(join(dir, 'meta'));
      const journal = JSON.parse(
        readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
      ) as { entries: { tag: string; when: number }[] };
      const index = journal.entries.findIndex((entry) =>
        readFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8').includes('ADD `baseSha`'),
      );
      expect(index).toBeGreaterThan(0);
      const entries = journal.entries.slice(0, index);
      for (const entry of entries)
        writeFileSync(
          join(dir, `${entry.tag}.sql`),
          readFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`)),
        );
      writeFileSync(join(dir, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
      registerStepWriterGeneration(sqlite);
      migrate(drizzle(sqlite), { migrationsFolder: dir });
      sqlite.exec(
        "INSERT INTO team (id, name, createdAt) VALUES ('legacy-team', 'legacy', 1); INSERT INTO project (id, name, teamId) VALUES ('legacy-project', 'legacy', 'legacy-team'); INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum) VALUES ('legacy-todo', 'legacy-team', 'legacy-project', 'legacy', 1, 1)",
      );
      sqlite.exec(
        "INSERT INTO build (id, todoId, withPlan, triggerSource, createdAt) VALUES ('legacy-build', 'legacy-todo', 1, 'user', 123)",
      );
      migrateDatabase(drizzle(sqlite) as never, sqlite, MIGRATIONS_FOLDER);
      expect(sqlite.prepare('SELECT id, createdAt, baseSha, harnessHash FROM build').all()).toEqual(
        [{ id: 'legacy-build', createdAt: 123, baseSha: null, harnessHash: null }],
      );
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
