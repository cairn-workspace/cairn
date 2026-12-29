import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DB_TABLES } from '@cairn/shared';
import Database from 'better-sqlite3';
import { is, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { getTableConfig, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, openMemoryDb } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { seed } from '../src/db/seed.js';

const RETIRED_TABLES = [
  'step',
  'step_quota',
  'step_subscription',
  'step_schedule',
  'step_schedule_outcome',
  'step_memory_trace',
  'step_turn_state',
  'step_skill_injection',
  'step_blocker_handoff',
  'step_usage',
  'steer_pending',
  'stop_pending',
  'queued_message',
  'step_route',
  'computer_skill',
  'design_comment',
  'design_share',
  'memory_consolidation',
  'skill_learning_event',
  'skill_learning_suppression',
  'claude_subscription',
  'devin_subscription',
  'antigravity_subscription',
  'agent_profile',
  'todo_board_message',
  'todo_swarm_state',
];

const RETIRED_TABLE_SET = new Set(RETIRED_TABLES);

const SCHEMA_TABLES = [
  ...DB_TABLES,
  'tool_result',
  'runner_bootstrap_job',
  'account_sync',
  'automation_delivery_log',
  'automation_run',
  'coordinator_turn_outcome',
  'handoff_routing_receipt',
  'worker_scope_lease',
  'worker_scope_wait',
  'memory_fts_meta',
  'oar_session_followup',
  'outside_usage',
  'provider_credential_state',
  'secret_audit',
  'session',
  'stream_checkpoint',
  'worker_usage_minute',
  'helper_report',
  'feedback_report',
  'team_global_instructions',
].filter((name) => !RETIRED_TABLE_SET.has(name));

describe('the schema and migration journal (the 01 §6 list)', () => {
  test('the drizzle schema table-name set includes DB_TABLES and live extra tables', () => {
    const tables = Object.values(schema).filter((v) => is(v, SQLiteTable));
    const names = tables.map((t) => getTableConfig(t as SQLiteTable).name).sort();
    expect(names).toEqual([...SCHEMA_TABLES].sort());
    expect(names).toHaveLength(SCHEMA_TABLES.length);
    for (const retired of RETIRED_TABLES) expect(names).not.toContain(retired);
    expect(names).toContain('autonomous_merge_admission');
    expect(names).toContain('chief');
    expect(names).toContain('attachment');
    expect(names).not.toContain('branch_sync');
    expect(names).not.toContain('thread_conversation');
    expect(names).not.toContain('thread_entry');
    expect(names).not.toContain('harness_profile');
    expect(names).toContain('github_connection');
    expect(names).toContain('schedule');
    expect(names).not.toContain('schedule_report');
    expect(names).not.toContain('shell_command');
    expect(names).toContain('gate_verdict');
  });

  test('the migration SQL is committed and covers every table (accumulated across migrations)', () => {
    const journal = JSON.parse(
      readFileSync(resolve(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string }[] };
    expect(journal.entries.length).toBeGreaterThanOrEqual(1);
    const allSql = journal.entries
      .map((entry) => readFileSync(resolve(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8'))
      .join('\n');
    for (const table of SCHEMA_TABLES) {
      expect(allSql, `missing CREATE TABLE \`${table}\``).toContain(`CREATE TABLE \`${table}\``);
    }
  });

  test.each(['0067_schedule_report', '0068_odd_cloak', '0069_push_delivery'])(
    'upgrades a database migrated through %s without rewriting its migration history',
    (previousTag) => {
      const previous = makeTestTempDir('cairn-1405-migrations-');
      const sqlite = new Database(':memory:');
      const db = drizzle(sqlite, { schema });
      try {
        const journal = JSON.parse(
          readFileSync(resolve(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
        ) as { entries: { tag: string; when: number }[] };
        const tip = journal.entries.findIndex((entry) => entry.tag === previousTag);
        if (tip < 0) throw new Error('previous migration missing');
        const entries = journal.entries.slice(0, tip + 1);
        mkdirSync(join(previous, 'meta'));
        writeFileSync(
          join(previous, 'meta/_journal.json'),
          JSON.stringify({ ...journal, entries }),
        );
        for (const entry of entries)
          copyFileSync(
            resolve(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
            join(previous, `${entry.tag}.sql`),
          );
        migrate(db, { migrationsFolder: previous });
        db.run(sql`INSERT INTO team (id, name, createdAt) VALUES ('legacy', 'Legacy', 0)`);
        migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
        const columns = db.all(sql`PRAGMA table_info(api_key)`) as { name: string }[];
        expect(columns.some((column) => column.name === 'machineAccess')).toBe(true);
        expect(db.select().from(schema.autonomousMergeAdmission).all()).toEqual([]);
      } finally {
        sqlite.close();
        rmSync(previous, { recursive: true, force: true });
      }
    },
  );

  test('upgrades a database already migrated through the previous main migration', () => {
    const journal = JSON.parse(
      readFileSync(resolve(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const previous = journal.entries.slice(0, -1);
    const directory = makeTestTempDir('cairn-migration-prefix-');
    const sqlite = new Database(':memory:');
    try {
      mkdirSync(resolve(directory, 'meta'));
      writeFileSync(
        resolve(directory, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries: previous }),
      );
      for (const entry of previous)
        copyFileSync(
          resolve(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
          resolve(directory, `${entry.tag}.sql`),
        );
      const db = drizzle(sqlite, { schema });
      migrate(db, { migrationsFolder: directory });
      db.run(sql`INSERT INTO team (id, name, createdAt) VALUES ('legacy', 'Legacy', 0)`);
      db.run(sql`INSERT INTO user (id, displayName) VALUES ('legacy-user', 'Legacy Owner')`);
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      seed(db);
      const remainingTables = (
        db.all(sql`SELECT name FROM sqlite_master WHERE type = 'table'`) as { name: string }[]
      ).map((r) => r.name);
      expect(remainingTables).not.toContain('antigravity_subscription');
      expect(remainingTables).not.toContain('claude_subscription');
      expect(remainingTables).not.toContain('devin_subscription');
      expect(db.select().from(schema.pushDelivery).all()).toEqual([]);
    } finally {
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('upgrades a pre-0332 database with legacy antigravity_subscription rows into provider', () => {
    const journal = JSON.parse(
      readFileSync(resolve(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const dropIdx = journal.entries.findIndex((entry) => entry.tag.startsWith('0332_'));
    expect(dropIdx).toBeGreaterThan(0);
    const beforeDrop = journal.entries.slice(0, dropIdx);
    const directory = makeTestTempDir('cairn-migration-pre-0332-');
    const sqlite = new Database(':memory:');
    try {
      mkdirSync(resolve(directory, 'meta'));
      writeFileSync(
        resolve(directory, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries: beforeDrop }),
      );
      for (const entry of beforeDrop)
        copyFileSync(
          resolve(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
          resolve(directory, `${entry.tag}.sql`),
        );
      const db = drizzle(sqlite, { schema });
      migrate(db, { migrationsFolder: directory });
      db.run(sql`INSERT INTO team (id, name, createdAt) VALUES ('legacy', 'Legacy', 0)`);
      db.run(sql`INSERT INTO user (id, displayName) VALUES ('legacy-user', 'Legacy Owner')`);
      db.run(
        sql`INSERT INTO antigravity_subscription (id, teamId, label, tokenCipher, enabledAt, createdAt) VALUES ('legacy-agy-key', 'legacy', 'Gemini Key', 'v1:sealed', 1, 1)`,
      );
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      seed(db);
      const remainingTables = (
        db.all(sql`SELECT name FROM sqlite_master WHERE type = 'table'`) as { name: string }[]
      ).map((r) => r.name);
      expect(remainingTables).not.toContain('antigravity_subscription');
      expect(remainingTables).not.toContain('claude_subscription');
      expect(remainingTables).not.toContain('devin_subscription');
      expect(
        db
          .select()
          .from(schema.provider)
          .all()
          .find((p) => p.id === 's126-google-legacy-agy-key'),
      ).toMatchObject({
        id: 's126-google-legacy-agy-key',
        teamId: 'legacy',
        providerId: 'google',
        apiKeyCipher: 'v1:sealed',
      });
    } finally {
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('upgrades a database that already applied 0152_action_journal', () => {
    const journal = JSON.parse(
      readFileSync(resolve(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'),
    ) as { entries: { tag: string; when: number }[] };
    const tip = journal.entries.findIndex((entry) => entry.tag === '0152_action_journal');
    if (tip < 0) throw new Error('0152_action_journal missing');
    const applied = journal.entries.slice(0, tip + 1);
    const directory = makeTestTempDir('cairn-migration-0151-');
    const sqlite = new Database(':memory:');
    try {
      mkdirSync(resolve(directory, 'meta'));
      writeFileSync(
        resolve(directory, 'meta/_journal.json'),
        JSON.stringify({ ...journal, entries: applied }),
      );
      for (const entry of applied)
        copyFileSync(
          resolve(MIGRATIONS_FOLDER, `${entry.tag}.sql`),
          resolve(directory, `${entry.tag}.sql`),
        );
      const db = drizzle(sqlite);
      migrate(db, { migrationsFolder: directory });
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      const names = db.all(sql`SELECT name FROM sqlite_master WHERE type = 'table'`) as {
        name: string;
      }[];
      expect(names.map((row) => row.name)).toEqual(
        expect.arrayContaining(['action_proposal', 'action_subscriber', 'hosted_cleanup_outbox']),
      );
    } finally {
      sqlite.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test('the migrations apply cleanly to an in-memory db', () => {
    expect(() => openMemoryDb()).not.toThrow();
  });
});

describe('seed (02 §2 single user + team shape-kept at one row)', () => {
  test('idempotent: a second seed returns the same user/team', () => {
    const db = openMemoryDb();
    const first = seed(db);
    const second = seed(db);
    expect(second.user.id).toBe(first.user.id);
    expect(second.team.id).toBe(first.team.id);
    expect(first.team.plan).toBe('free');
  });
});
