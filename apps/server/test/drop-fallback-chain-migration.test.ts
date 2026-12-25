import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, onTestFinished, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';

const DROP_TAG = '0284_drop_fallback_chain';

function tablesDroppedAfter(tag: string): Set<string> {
  const journal = JSON.parse(
    readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
  ) as { entries: { tag: string }[] };
  const cut = journal.entries.findIndex((entry) => entry.tag === tag);
  expect(cut).toBeGreaterThan(0);
  const dropped = new Set<string>();
  for (const entry of journal.entries.slice(cut + 1)) {
    const sql = readFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8');
    for (const match of sql.matchAll(/DROP TABLE (?:IF EXISTS )?`(\w+)`/g)) {
      const table = match[1] ?? '';
      if (!table.startsWith('__new_')) dropped.add(table);
    }
  }
  return dropped;
}

type Row = Record<string, unknown>;

function migrationsBefore(dir: string, tag: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'));
  const entries = journal.entries as { tag: string }[];
  const cut = entries.findIndex((entry) => entry.tag === tag);
  expect(cut).toBeGreaterThan(0);
  const kept = entries.slice(0, cut);
  const prior = join(dir, 'prior');
  mkdirSync(join(prior, 'meta'), { recursive: true });
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  for (const entry of kept) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
  }
  return prior;
}

function tableCounts(sqlite: Database.Database): Row {
  const tables = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '__drizzle%' ORDER BY name",
    )
    .all() as { name: string }[];
  return Object.fromEntries(
    tables.map(({ name }) => [
      name,
      (sqlite.prepare(`SELECT count(*) AS n FROM "${name}"`).get() as { n: number }).n,
    ]),
  );
}

test('the upgrade drops only the backup chain and keeps every routing rule and every other row', () => {
  const dir = makeTestTempDir('drop-fallback-chain-');
  onTestFinished(() => {
    releaseTestTempDir(dir);
  });
  const path = join(dir, 'server.db');
  const source = new Database(path);
  source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
  migrateDatabase(drizzle(source, { schema }), source, migrationsBefore(dir, DROP_TAG));
  const insert = (table: string, row: Row) => {
    const columns = Object.keys(row);
    source
      .prepare(
        `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      )
      .run(...Object.values(row));
  };
  insert('team', { id: 'team-a', name: 'A', createdAt: 1 });
  insert('team', { id: 'team-b', name: 'B', createdAt: 2 });
  insert('routing_rule', {
    id: 'rule-chain',
    teamId: 'team-b',
    use: 'coordinator',
    provider: 'relay',
    modelId: 'one',
    thinkingLevel: 'high',
    requiredCapabilities: JSON.stringify({ mcpServers: ['figma'] }),
    seededFromAgentId: 'agent-1',
    fallbackModels: JSON.stringify([{ provider: 'relay', modelId: 'two' }]),
    createdAt: 5,
    updatedAt: 6,
  });
  insert('routing_rule', {
    id: 'rule-plain',
    teamId: 'team-a',
    use: 'coordinator',
    provider: 'claude-code',
    modelId: 'sonnet',
    fallbackModels: null,
    createdAt: 7,
    updatedAt: 8,
  });
  const before = source
    .prepare('SELECT * FROM routing_rule ORDER BY id')
    .all()
    .map((row) => {
      const { fallbackModels: _dropped, ...kept } = row as Row;
      return { ...kept, serviceTier: null };
    });
  const countsBefore = tableCounts(source);
  source.close();

  const { sqlite } = openDbWithHandle(path);
  try {
    const columns = (sqlite.prepare('PRAGMA table_info(routing_rule)').all() as { name: string }[])
      .map((c) => c.name)
      .sort();
    expect(columns).not.toContain('fallbackModels');
    expect(columns).toEqual(Object.keys(before[0]!).sort());
    expect(sqlite.prepare('SELECT * FROM routing_rule ORDER BY id').all()).toEqual(before);
    const countsAfter = tableCounts(sqlite);
    expect(Object.keys(countsAfter)).not.toContain('pairing_request');
    const droppedLater = tablesDroppedAfter(DROP_TAG);
    for (const [table, count] of Object.entries(countsBefore)) {
      if (droppedLater.has(table)) continue;
      expect({ table, count: countsAfter[table] }).toEqual({ table, count });
    }
  } finally {
    sqlite.close();
  }
});
