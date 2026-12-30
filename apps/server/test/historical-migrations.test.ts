import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { migrate } from 'drizzle-orm/better-sqlite3/migrator';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, registerStepWriterGeneration } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { SESSION_REWORK_BRIEF } from '../src/services/conversations/transcript-origin-stored-texts.js';
import { backfillTokenUsageCost } from '../src/services/providers/token-usage-cost.js';
import { insertLegacyUserAndTeam } from './helpers.js';
import { migrateAll, migrateUpTo, migrationsThrough } from './migrate-helpers.js';

const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as {
  entries: { idx: number; tag: string; when: number }[];
};

// Before `0310_retire_step_tables` the database still carries the step triggers.
const EXPECTED_TRIGGERS = [
  { name: 'agent_memory_require_writer_generation_layer' },
  { name: 'step_bg_task_orphan_on_release' },
  { name: 'step_git_key_revoke_on_delete' },
  { name: 'step_git_key_revoke_on_release' },
  { name: 'step_require_writer_generation_delete' },
  { name: 'step_require_writer_generation_insert' },
  { name: 'step_require_writer_generation_update' },
];

const AFTER_STEP_RETIRE_TRIGGERS = [
  { name: 'agent_memory_require_writer_generation_layer' },
  { name: 'session_kind_enum_insert' },
  { name: 'session_kind_enum_update' },
  { name: 'session_status_enum_insert' },
  { name: 'session_status_enum_update' },
  { name: 'todo_run_on_build_insert' },
  { name: 'todo_run_on_todo_insert' },
  { name: 'todo_run_on_todo_relink' },
];

const RETIRE_STEP_CUT = journal.entries.findIndex((entry) =>
  entry.tag.endsWith('_retire_step_tables'),
);
const PRE_RETIRE_STEP_TAG =
  RETIRE_STEP_CUT > 0 ? (journal.entries[RETIRE_STEP_CUT - 1]?.tag ?? '') : '';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function tempDir(prefix: string): string {
  const dir = makeTestTempDir(prefix);
  dirs.push(dir);
  return dir;
}

function withSqlite<T>(
  prefix: string,
  fn: (sqlite: Database.Database, directory: string) => T,
  options: { memory?: boolean; filename?: string; foreignKeys?: boolean } = {},
): T {
  const directory = tempDir(prefix);
  const target = options.memory ? ':memory:' : join(directory, options.filename ?? 'db.sqlite');
  const sqlite = new Database(target);
  if (options.foreignKeys) sqlite.pragma('foreign_keys = ON');
  try {
    return fn(sqlite, directory);
  } finally {
    sqlite.close();
  }
}

function priorDirBeforeCut(directory: string, cut: number, name = 'prior'): string {
  const prior = join(directory, name);
  mkdirSync(join(prior, 'meta'), { recursive: true });
  const entries = journal.entries.slice(0, cut);
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries }));
  for (const entry of entries) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
  }
  return prior;
}

function historicalCiFixPrompt(
  prNumber: number,
  prUrl: string | null,
  round: number,
  failures: { name: string; conclusion: string; summary: string | null }[],
): string {
  const listed = failures
    .map(
      (f) =>
        `- ${f.name}（${f.conclusion}）${f.summary !== null ? `：${f.summary.slice(0, 800)}` : ''}`,
    )
    .join('\n');
  return [
    `[ci-fix] CI 修复轮（第 ${round} 轮）：PR #${prNumber}${prUrl !== null ? `（${prUrl}）` : ''} 的 CI 检查未通过。`,
    '',
    '失败的检查：',
    listed,
    '',
    '请修复以上检查，并在同一分支上推送（不要新开分支、不要合并 PR）；推送后 CI 会重跑，系统会继续轮询直到检查通过。',
  ].join('\n');
}

function historicalMergeConflictPrompt(
  prNumber: number,
  defaultBranch: string,
  round: number,
): string {
  return [
    `[merge-conflict] 解冲突轮（第 ${round} 轮）：PR #${prNumber} 与默认分支「${defaultBranch}」冲突，GitHub 合并不了。`,
    '',
    `请获取 origin '${defaultBranch}' 并按仓库自身规则解决冲突（merge 或 rebase 均可）后推送更新；推送后 CI 会重跑，系统会继续轮询。`,
  ].join('\n');
}

describe('historical migrations', () => {
  test.each(['fresh', 'upgrade'])(
    '%s migration adds nullable agent attachment provenance without losing human files',
    (mode) => {
      withSqlite(
        'cairn-agent-attachment-migration-',
        (sqlite, directory) => {
          const db = drizzle(sqlite);
          const cut = journal.entries.findIndex((entry) =>
            entry.tag.endsWith('_agent_attachments'),
          );
          expect(cut).toBeGreaterThan(0);
          expect(journal.entries[cut]!.when).toBeGreaterThan(journal.entries[cut - 1]!.when);
          const prior = priorDirBeforeCut(directory, cut);
          migrate(db, { migrationsFolder: mode === 'upgrade' ? prior : MIGRATIONS_FOLDER });
          sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)");
          sqlite.exec(
            "INSERT INTO attachment (id, teamId, createdBy, fileName, mimeType, sizeBytes, storageKey, grantId, scope, status, createdAt) VALUES ('human', 'team', 'user', 'report.txt', 'text/plain', 1, 'team/human.txt', 'grant', 'message', 'ready', 1)",
          );
          migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
          expect(sqlite.prepare('SELECT id, status, todoId, sha256 FROM attachment').get()).toEqual(
            {
              id: 'human',
              status: 'ready',
              todoId: null,
              sha256: null,
            },
          );
          expect(
            sqlite
              .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
              .all(),
          ).toEqual(AFTER_STEP_RETIRE_TRIGGERS);
        },
        { memory: true },
      );
    },
  );

  test.each(['fresh', 'upgrade'])(
    '%s migration adds nullable archivedAt and preserves task phases',
    (mode) => {
      withSqlite('cairn-archive-migration-', (sqlite, directory) => {
        const db = drizzle(sqlite);
        const cut = journal.entries.findIndex((entry) => entry.tag.endsWith('_todo_archive'));
        expect(cut).toBeGreaterThan(0);
        expect(journal.entries[cut]!.when).toBeGreaterThan(journal.entries[cut - 1]!.when);
        const prior = priorDirBeforeCut(directory, cut);
        migrate(db, { migrationsFolder: mode === 'upgrade' ? prior : MIGRATIONS_FOLDER });
        sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('retained', 'Retained', 1)");
        sqlite.exec(
          "INSERT INTO project (id, teamId, name) VALUES ('project', 'retained', 'Project')",
        );
        sqlite.exec(
          "INSERT INTO todo (id, teamId, projectId, title, phase, phaseAt, seqNum) VALUES ('task', 'retained', 'project', 'Task', 'done', 42, 1)",
        );
        migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
        expect(sqlite.prepare('SELECT phase, phaseAt, archivedAt FROM todo').get()).toEqual({
          phase: 'done',
          phaseAt: 42,
          archivedAt: null,
        });
        expect(
          sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
            .all(),
        ).toEqual(AFTER_STEP_RETIRE_TRIGGERS);
        sqlite.exec('UPDATE todo SET archivedAt = 123');
        migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
        expect(sqlite.prepare('SELECT phase, archivedAt FROM todo').get()).toEqual({
          phase: 'done',
          archivedAt: 123,
        });
      });
    },
  );

  test('migration journal keeps its trailing newline', () => {
    expect(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8').endsWith('\n')).toBe(
      true,
    );
  });

  test('blocked-by migration upgrades main without changing schema or unrelated holds', () => {
    withSqlite('cairn-blocked-by-upgrade-', (sqlite, directory) => {
      const index = journal.entries.findIndex((entry) => entry.tag.endsWith('_blocked_by_hold'));
      const migration = journal.entries[index];
      const previous = journal.entries[index - 1];
      if (migration === undefined || previous === undefined) throw new Error('Missing predecessor');
      expect(migration.idx).toBe(previous.idx + 1);
      expect(migration.when).toBeGreaterThan(
        Math.max(...journal.entries.slice(0, index).map((entry) => entry.when)),
      );
      migrateUpTo(sqlite, directory, previous.tag);
      const schemaSql = sqlite.prepare('SELECT sql FROM sqlite_master ORDER BY name').all();
      const insert = sqlite.prepare(
        'INSERT INTO step (id, buildId, kind, status, createdAt, holdReason, holdUntil) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      insert.run('pending', 'build', 'session', 'pending', 1, 'research-before-plan', 100);
      insert.run('quota-waiting', 'build', 'plan', 'waiting_quota', 1, 'research-before-plan', 200);
      insert.run('unrelated', 'build', 'session', 'pending', 1, 'quota', 300);
      migrateUpTo(sqlite, directory, migration.tag);
      expect(sqlite.prepare('SELECT sql FROM sqlite_master ORDER BY name').all()).toEqual(
        schemaSql,
      );
      expect(
        sqlite.prepare('SELECT id, status, holdReason, holdUntil FROM step ORDER BY id').all(),
      ).toEqual([
        { id: 'pending', status: 'pending', holdReason: 'blocked-by', holdUntil: 100 },
        { id: 'quota-waiting', status: 'waiting_quota', holdReason: 'blocked-by', holdUntil: 200 },
        { id: 'unrelated', status: 'pending', holdReason: 'quota', holdUntil: 300 },
      ]);
      migrateUpTo(sqlite, directory, PRE_RETIRE_STEP_TAG);
      expect(
        sqlite.prepare("SELECT count(*) AS count FROM step WHERE holdReason = 'blocked-by'").get(),
      ).toEqual({ count: 2 });
    });
  });

  test('past automatic retries become retry builds while person and Coordinator restarts stay user', () => {
    withSqlite(
      'build-retry-trigger-',
      (sqlite, directory) => {
        migrateUpTo(sqlite, directory, '0180_step_git_key_lifetime');
        sqlite.exec(`
          INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1);
          INSERT INTO project (id, teamId, name) VALUES ('project', 'team', 'Project');
          INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum)
            VALUES ('auto', 'team', 'project', 'Auto', 1, 1),
                   ('person', 'team', 'project', 'Person', 1, 2),
                   ('coordinator', 'team', 'project', 'Coordinator', 1, 3),
                   ('late', 'team', 'project', 'Late', 1, 4);
          INSERT INTO build (id, todoId, withPlan, prevPhase, triggerSource, createdAt)
            VALUES ('auto-failed', 'auto', 0, 'todo', 'user', 1000),
                   ('auto-retry', 'auto', 0, 'failed', 'user', 2003),
                   ('person-failed', 'person', 0, 'todo', 'user', 1000),
                   ('person-restart', 'person', 0, 'failed', 'user', 2003),
                   ('coordinator-failed', 'coordinator', 0, 'todo', 'user', 1000),
                   ('coordinator-restart', 'coordinator', 0, 'failed', 'user', 2003),
                   ('late-failed', 'late', 0, 'todo', 'user', 1000),
                   ('late-start', 'late', 0, 'failed', 'user', 60000);
          INSERT INTO build_feedback (id, buildId, kind, side, feedback, actor, createdAt)
            VALUES ('f1', 'auto-failed', 'restart', 'build', '', 'cairn', 2000),
                   ('f2', 'person-failed', 'restart', 'build', 'Use the fixture', 'Owner', 2000),
                   ('f3', 'coordinator-failed', 'restart', 'build', 'Try again', 'Coordinator', 2000),
                   ('f4', 'late-failed', 'restart', 'build', '', 'cairn', 2000);
          INSERT INTO step (id, buildId, kind, status, byPerson, createdAt)
            VALUES ('s1', 'auto-retry', 'session', 'success', 0, 2003),
                   ('s2', 'person-restart', 'session', 'success', 1, 2003),
                   ('s3', 'coordinator-restart', 'session', 'success', 0, 2003),
                   ('s4', 'late-start', 'session', 'success', 0, 60000);
        `);
        migrateAll(sqlite);
        expect(sqlite.prepare('SELECT id, triggerSource FROM build ORDER BY id').all()).toEqual([
          { id: 'auto-failed', triggerSource: 'user' },
          { id: 'auto-retry', triggerSource: 'retry' },
          { id: 'coordinator-failed', triggerSource: 'user' },
          { id: 'coordinator-restart', triggerSource: 'user' },
          { id: 'late-failed', triggerSource: 'user' },
          { id: 'late-start', triggerSource: 'user' },
          { id: 'person-failed', triggerSource: 'user' },
          { id: 'person-restart', triggerSource: 'user' },
        ]);
      },
      { memory: true, foreignKeys: true },
    );
  });

  test('the upgrade links each Coordinator-owned task to its latest wake so a finished turn can hand it over', () => {
    withSqlite('cairn-coordinator-turn-', (sqlite, directory) => {
      const db = drizzle(sqlite);
      const cut = journal.entries.findIndex((entry) => entry.tag.endsWith('_coordinator_turn'));
      expect(cut).toBeGreaterThan(0);
      migrate(db, { migrationsFolder: priorDirBeforeCut(directory, cut) });
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)");
      sqlite.exec("INSERT INTO project (id, teamId, name) VALUES ('project', 'team', 'Project')");
      const insertTodo = sqlite.prepare(
        "INSERT INTO todo (id, teamId, projectId, title, phase, phaseAt, seqNum, lastNotifiedOwner, lastNotifiedWork) VALUES (?, 'team', 'project', 'Task', 'failed', 1, ?, ?, ?)",
      );
      insertTodo.run('owned', 1, 'coordinator', 'failed:b:1');
      insertTodo.run('unwoken', 2, 'coordinator', 'failed:c:1');
      insertTodo.run('mine', 3, 'owner', 'confirm:d:1');
      const insertWake = sqlite.prepare(
        "INSERT INTO step (id, buildId, kind, status, prompt, createdAt) VALUES (?, 'thread', 'chief', 'done', ?, ?)",
      );
      insertWake.run('old-wake', '[wake:failed] provenance=watch:owned\nold', 10);
      insertWake.run('new-wake', '[wake:failed] provenance=watch:owned\nnew', 20);
      insertWake.run('mine-wake', '[wake:gate] provenance=watch:mine\nx', 30);
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      const turns = Object.fromEntries(
        (
          sqlite.prepare('SELECT id, coordinatorTurn FROM todo ORDER BY id').all() as {
            id: string;
            coordinatorTurn: string | null;
          }[]
        ).map((row) => [
          row.id,
          row.coordinatorTurn === null ? null : JSON.parse(row.coordinatorTurn),
        ]),
      );
      expect(turns).toEqual({
        mine: null,
        owned: { stepId: 'new-wake', workKey: 'failed:b:1' },
        unwoken: null,
      });
    });
  });

  test('the migration seeds the default Runner from the session rule machine, else the only machine', () => {
    const sqlite = new Database(':memory:');
    try {
      sqlite.exec(
        'CREATE TABLE team (id TEXT PRIMARY KEY); CREATE TABLE machine (id TEXT PRIMARY KEY, teamId TEXT); CREATE TABLE routing_rule (teamId TEXT, use TEXT, machineId TEXT);',
      );
      sqlite.exec(
        "INSERT INTO team VALUES ('ruled'), ('single'), ('several'), ('none');" +
          "INSERT INTO machine VALUES ('r1', 'ruled'), ('r2', 'ruled'), ('s1', 'single'), ('v1', 'several'), ('v2', 'several');" +
          "INSERT INTO routing_rule VALUES ('ruled', 'review', 'r1'), ('ruled', 'session', 'r2'), ('single', 'session', NULL);",
      );
      sqlite.exec(
        readFileSync(join(MIGRATIONS_FOLDER, '0164_default_runner.sql'), 'utf8').replaceAll(
          '--> statement-breakpoint',
          '',
        ),
      );
      expect(sqlite.prepare('SELECT id, defaultMachineId FROM team ORDER BY id').all()).toEqual([
        { id: 'none', defaultMachineId: null },
        { id: 'ruled', defaultMachineId: 'r2' },
        { id: 'several', defaultMachineId: null },
        { id: 'single', defaultMachineId: 's1' },
      ]);
    } finally {
      sqlite.close();
    }
  });

  test('upgrade drops team.actionTier and strips the removed autonomy keys, keeping the rest', () => {
    const dropIndex = journal.entries.findIndex((entry) => entry.tag.endsWith('_drop_action_tier'));
    const prevTag = journal.entries[dropIndex - 1]?.tag ?? '';
    expect(dropIndex).toBeGreaterThan(0);
    withSqlite('cairn-drop-autonomy-knobs-migration-', (sqlite, directory) => {
      migrateUpTo(sqlite, directory, prevTag);
      sqlite.exec(
        "INSERT INTO team (id, name, createdAt, actionTier) VALUES ('team', 'Team', 1, 'guarded')",
      );
      sqlite.prepare('INSERT INTO project (id, teamId, name, autonomy) VALUES (?, ?, ?, ?)').run(
        'tuned',
        'team',
        'Tuned',
        JSON.stringify({
          enabled: false,
          quietMinutes: 0,
          cooldownMinutes: 0,
          dailyBudgetUsd: 0,
          actionTier: 'guarded',
          planAutoApproveEnabled: false,
        }),
      );
      sqlite.exec("INSERT INTO project (id, teamId, name) VALUES ('plain', 'team', 'Plain')");
      migrateAll(sqlite);
      expect(sqlite.prepare("SELECT name FROM pragma_table_info('team')").all()).not.toContainEqual(
        {
          name: 'actionTier',
        },
      );
      expect(sqlite.prepare("SELECT name FROM pragma_table_info('team')").all()).not.toContainEqual(
        {
          name: 'maxAutonomousMergesPerDay',
        },
      );
      expect(
        sqlite.prepare("SELECT name FROM pragma_table_info('project')").all(),
      ).not.toContainEqual({
        name: 'splitPolicy',
      });
      expect(
        sqlite
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'autonomy_pause'",
          )
          .get(),
      ).toBeUndefined();
      const rows = sqlite.prepare('SELECT id, autonomy FROM project ORDER BY id').all() as {
        id: string;
        autonomy: string | null;
      }[];
      expect(rows.map((row) => [row.id, row.autonomy && JSON.parse(row.autonomy)])).toEqual([
        ['plain', null],
        ['tuned', { enabled: false }],
      ]);
    });
  });

  test('migration 0256 strips non-host computerKind values and retires offline VM machine rows', () => {
    withSqlite('cairn-drop-legacy-vm-', (sqlite, directory) => {
      migrateUpTo(sqlite, directory, '0255_runner_auto_dispatch');
      sqlite.pragma('foreign_keys = OFF');
      const insert = sqlite.prepare(
        'INSERT INTO machine (id, teamId, name, online, retiredAt, capabilities) VALUES (?, ?, ?, ?, ?, ?)',
      );
      insert.run(
        'vm-offline',
        'team',
        'vm-offline',
        0,
        null,
        JSON.stringify({ mcpServers: ['figma'], skills: [], computer: true, computerKind: 'vm' }),
      );
      insert.run(
        'vm-already-retired',
        'team',
        'vm-already-retired',
        0,
        12345,
        JSON.stringify({ mcpServers: [], skills: [], computerKind: 'vm' }),
      );
      insert.run(
        'vm-online',
        'team',
        'vm-online',
        1,
        null,
        JSON.stringify({ mcpServers: [], skills: [], computerKind: 'vm' }),
      );
      insert.run(
        'unknown-kind',
        'team',
        'unknown-kind',
        0,
        null,
        JSON.stringify({ mcpServers: ['docs'], skills: [], computerKind: 'legacy-unknown' }),
      );
      insert.run(
        'host-offline',
        'team',
        'host-offline',
        0,
        null,
        JSON.stringify({ mcpServers: [], skills: [], computer: true, computerKind: 'host' }),
      );
      insert.run('null-caps', 'team', 'null-caps', 0, null, null);

      migrateAll(sqlite);

      const rows = sqlite
        .prepare('SELECT id, retiredAt, capabilities FROM machine ORDER BY id')
        .all() as { id: string; retiredAt: number | null; capabilities: string | null }[];
      const byId = new Map(rows.map((row) => [row.id, row]));

      expect(byId.get('vm-offline')?.retiredAt).not.toBeNull();
      expect(JSON.parse(byId.get('vm-offline')!.capabilities!)).toEqual({
        mcpServers: ['figma'],
        skills: [],
        computer: true,
      });

      expect(byId.get('vm-already-retired')?.retiredAt).toBe(12345);
      expect(JSON.parse(byId.get('vm-already-retired')!.capabilities!)).toEqual({
        mcpServers: [],
        skills: [],
      });

      expect(byId.get('vm-online')?.retiredAt).toBeNull();
      expect(JSON.parse(byId.get('vm-online')!.capabilities!)).toEqual({
        mcpServers: [],
        skills: [],
      });

      expect(byId.get('unknown-kind')?.retiredAt).toBeNull();
      expect(JSON.parse(byId.get('unknown-kind')!.capabilities!)).toEqual({
        mcpServers: ['docs'],
        skills: [],
      });

      expect(byId.get('host-offline')?.retiredAt).toBeNull();
      expect(JSON.parse(byId.get('host-offline')!.capabilities!)).toEqual({
        mcpServers: [],
        skills: [],
        computer: true,
        computerKind: 'host',
      });

      expect(byId.get('null-caps')?.retiredAt).toBeNull();
      expect(byId.get('null-caps')?.capabilities).toBeNull();
    });
  });

  test('migration initializes only existing cairn projects and never reassigns modes', () => {
    withSqlite('cairn-evidence-store-', (sqlite, directory) => {
      migrateUpTo(sqlite, directory, '0131_project_group');
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)");
      const insert = sqlite.prepare(
        'INSERT INTO project (id, name, teamId, repoKind, githubRepo) VALUES (?, ?, ?, ?, ?)',
      );
      insert.run('cairn', 'Cairn', 'team', 'github', 'xiechimon/cairn');
      insert.run('cairn-mixed', 'Cairn mixed case', 'team', 'github', 'Xiechimon/Cairn');
      insert.run('other', 'Other', 'team', 'github', 'example/app');
      insert.run('fork', 'Fork', 'team', 'github', 'fork/cairn');
      insert.run('plain', 'Cairn', 'team', null, null);
      sqlite.exec(
        "INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum) VALUES ('todo', 'team', 'cairn', 'Task', 1, 1)",
      );
      sqlite.exec(
        "INSERT INTO build (id, todoId, withPlan, triggerSource, createdAt) VALUES ('old', 'todo', 0, 'user', 1)",
      );
      migrateAll(sqlite);
      insert.run('new-cairn', 'New Cairn', 'team', 'github', 'xiechimon/cairn');
      expect(sqlite.prepare('SELECT id, evidenceStore FROM project ORDER BY id').all()).toEqual([
        { id: 'cairn', evidenceStore: 'repository' },
        { id: 'cairn-mixed', evidenceStore: 'repository' },
        { id: 'fork', evidenceStore: 'attachments' },
        { id: 'new-cairn', evidenceStore: 'attachments' },
        { id: 'other', evidenceStore: 'attachments' },
        { id: 'plain', evidenceStore: 'attachments' },
      ]);
      expect(sqlite.prepare('SELECT evidenceStore FROM build').get()).toEqual({
        evidenceStore: null,
      });
      sqlite.exec("UPDATE project SET evidenceStore = 'attachments' WHERE id = 'cairn'");
      migrateAll(sqlite);
      expect(sqlite.prepare("SELECT evidenceStore FROM project WHERE id = 'cairn'").get()).toEqual({
        evidenceStore: 'attachments',
      });
    });
  });

  test('evidence migration upgrades its predecessor database without replacing its schema', () => {
    withSqlite('cairn-evidence-main-upgrade-', (sqlite, directory) => {
      const index = journal.entries.findIndex((entry) => entry.tag.endsWith('_evidence_store'));
      expect(index).toBeGreaterThanOrEqual(0);
      const evidence = journal.entries[index];
      const previous = journal.entries[index - 1];
      if (evidence === undefined || previous === undefined)
        throw new Error('Evidence migration must follow the existing main migrations');
      expect(evidence.idx).toBe(previous.idx + 1);
      expect(evidence.when).toBeGreaterThan(
        Math.max(...journal.entries.slice(0, index).map((entry) => entry.when)),
      );
      migrateUpTo(sqlite, directory, previous.tag);
      migrateAll(sqlite);
      expect(sqlite.prepare('SELECT evidenceStore FROM project').all()).toEqual([]);
      expect(sqlite.prepare('SELECT evidenceStore FROM build').all()).toEqual([]);
      expect(sqlite.prepare('SELECT coordinatorTurn FROM todo').all()).toEqual([]);
      expect(
        sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'feature_flag'").get(),
      ).toBeUndefined();
      expect(
        sqlite.prepare('SELECT name FROM sqlite_master WHERE name = ?').get('deploy_lease'),
      ).toBeDefined();
    });
  });

  test('external_effect, im_turn_origin and im_seen_inbound are created by the forward upgrade', () => {
    withSqlite('cairn-effects-migration-', (sqlite, directory) => {
      const db = drizzle(sqlite);
      const cut = journal.entries.findIndex((entry) => entry.tag.endsWith('_real_mathemanic'));
      expect(cut).toBeGreaterThan(0);
      migrate(db, { migrationsFolder: priorDirBeforeCut(directory, cut) });
      for (const name of ['external_effect', 'im_turn_origin', 'im_seen_inbound']) {
        expect(
          sqlite
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
            .get(name),
        ).toBeUndefined();
      }
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)");
      sqlite.exec("INSERT INTO user (id, displayName) VALUES ('u', 'Owner')");
      sqlite.exec(
        "INSERT INTO im_connection (id, teamId, userId, platform, accountLabel, status, secretCipher, pairedSenders, createdAt, updatedAt) VALUES ('c1', 'team', 'u', 'telegram', 'bot', 'ready', 'cipher', '[]', 1, 1)",
      );
      sqlite.exec(
        "INSERT INTO external_effect (id, teamId, scopeKind, scopeId, kind, dedupeKey, payload, state, dueAt, attempts, createdAt, updatedAt) VALUES ('e1', 'team', 'step', 's1', 'im-send', 'dk1', '{}', 'pending', 1, 0, 1, 1)",
      );
      sqlite.exec(
        "INSERT INTO im_turn_origin (stepId, connId, chatKey, senderId, threadId, createdAt) VALUES ('s1', 'c1', 'chat', 'u1', 't1', 1)",
      );
      sqlite.exec(
        "INSERT INTO im_seen_inbound (connId, messageId, createdAt) VALUES ('c1', 'm1', 1)",
      );
      expect(() =>
        sqlite.exec(
          "INSERT INTO external_effect (id, teamId, scopeKind, scopeId, kind, dedupeKey, payload, state, dueAt, attempts, createdAt, updatedAt) VALUES ('e2', 'team', 'step', 's1', 'im-send', 'dk1', '{}', 'pending', 1, 0, 1, 1)",
        ),
      ).toThrow(/UNIQUE/);
      expect(() =>
        sqlite.exec(
          "INSERT INTO external_effect (id, teamId, scopeKind, scopeId, kind, dedupeKey, payload, state, dueAt, attempts, createdAt, updatedAt) VALUES ('e3', 'team', 'step', 's1', 'im-send', 'dk3', '{}', 'weird', 1, 0, 1, 1)",
        ),
      ).toThrow(/CHECK/);
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      expect(sqlite.prepare('SELECT state FROM external_effect WHERE id = ?').get('e1')).toEqual({
        state: 'pending',
      });
      expect(
        sqlite.prepare('SELECT chatKey FROM im_turn_origin WHERE stepId = ?').get('s1'),
      ).toEqual({ chatKey: 'chat' });
    });
  });

  test('legacy db upgrade keeps all stored memories valid: three columns added but not filled', () => {
    const cut = journal.entries.findIndex((entry) =>
      /ALTER TABLE `agent_memory` ADD `invalidAt`/.test(
        readFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8'),
      ),
    );
    expect(cut, 'migration adding invalidAt missing from journal').toBeGreaterThan(0);
    withSqlite(
      'cairn-memory-legacy-',
      (sqlite, directory) => {
        const db = drizzle(sqlite, { schema });
        migrate(db, { migrationsFolder: priorDirBeforeCut(directory, cut) });
        const { teamId } = insertLegacyUserAndTeam(sqlite, {
          userId: 'user-legacy',
          teamId: 'team-legacy',
        });
        sqlite
          .prepare(
            'INSERT INTO agent_memory (id, agentId, teamId, title, content, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .run('legacy-1', 'agent-1', teamId, '旧记忆', '升级前写入', 1, 1);

        migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });

        expect(
          sqlite
            .prepare(
              'SELECT invalidAt, supersededBy, lastInjectedAt FROM agent_memory WHERE id = ?',
            )
            .get('legacy-1'),
        ).toEqual({ invalidAt: null, supersededBy: null, lastInjectedAt: null });
      },
      { filename: 'server.db' },
    );
  });

  test('dropping the own-computer switch retires its approvals and keeps other proposals', () => {
    withSqlite('cairn-own-computer-migration-', (sqlite, directory) => {
      const db = drizzle(sqlite);
      const cut = journal.entries.findIndex((entry) =>
        entry.tag.endsWith('_drop_own_computer_switch'),
      );
      expect(cut).toBeGreaterThan(0);
      migrate(db, { migrationsFolder: priorDirBeforeCut(directory, cut) });
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)");
      sqlite.exec(
        "INSERT INTO machine (id, teamId, name, online, lastSeenAt, ownComputerEnabled) VALUES ('mac', 'team', 'users-mac', 1, 1, 1)",
      );
      const insert = sqlite.prepare(
        "INSERT INTO action_proposal (id, teamId, actionId, targetId, inputJson, inputHash, status, expiresAt, createdAt) VALUES (?, 'team', ?, 't', '{}', 'h', ?, 9, 1)",
      );
      insert.run('app', 'user_computer.app', 'executed');
      insert.run('shell', 'user_computer.shell', 'pending');
      insert.run('other', 'project.delete', 'pending');
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      expect(sqlite.prepare('SELECT id, status FROM action_proposal ORDER BY id').all()).toEqual([
        { id: 'app', status: 'superseded' },
        { id: 'other', status: 'pending' },
        { id: 'shell', status: 'superseded' },
      ]);
      expect(
        (sqlite.prepare('PRAGMA table_info(machine)').all() as { name: string }[]).map(
          (column) => column.name,
        ),
      ).not.toContain('ownComputerEnabled');
    });
  });

  test('project group migration preserves existing projects and defaults new projects to ungrouped', () => {
    withSqlite('cairn-project-group-migration-', (sqlite, directory) => {
      const db = drizzle(sqlite);
      const cut = journal.entries.findIndex((entry) => entry.tag.endsWith('_project_group'));
      expect(cut).toBeGreaterThan(0);
      migrate(db, { migrationsFolder: priorDirBeforeCut(directory, cut) });
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)");
      sqlite.exec("INSERT INTO project (id, name, teamId) VALUES ('existing', 'Existing', 'team')");
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      sqlite.exec("INSERT INTO project (id, name, teamId) VALUES ('new', 'New', 'team')");
      expect(sqlite.prepare('SELECT id, name, `group` FROM project ORDER BY id').all()).toEqual([
        { id: 'existing', name: 'Existing', group: null },
        { id: 'new', name: 'New', group: null },
      ]);
      sqlite.exec("UPDATE project SET `group` = 'Side projects' WHERE id = 'existing'");
      migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
      expect(sqlite.prepare("SELECT `group` FROM project WHERE id = 'existing'").get()).toEqual({
        group: 'Side projects',
      });
    });
  });

  test.each(['fresh', 'upgrade'])(
    '%s queue migration preserves builds and cascades queued messages',
    (mode) => {
      withSqlite(
        'cairn-queue-migration-',
        (sqlite, directory) => {
          const db = drizzle(sqlite);
          const cut = journal.entries.findIndex((entry) => entry.tag.endsWith('_queued_message'));
          expect(cut).toBeGreaterThan(0);
          expect(journal.entries[cut]!.when).toBeGreaterThan(journal.entries[cut - 1]!.when);
          const prior = priorDirBeforeCut(directory, cut);
          // `queued_message` is itself dropped by `0310_retire_step_tables`, so the
          // cascade and column backfills are verified against the pre-retire tip.
          const forward = priorDirBeforeCut(directory, RETIRE_STEP_CUT, 'forward');
          migrate(db, { migrationsFolder: mode === 'upgrade' ? prior : forward });
          sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)");
          sqlite.exec(
            "INSERT INTO project (id, teamId, name) VALUES ('project', 'team', 'Project')",
          );
          sqlite.exec(
            "INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum) VALUES ('task', 'team', 'project', 'Task', 1, 1)",
          );
          sqlite.exec(
            "INSERT INTO build (id, todoId, withPlan, triggerSource, createdAt) VALUES ('build', 'task', 0, 'user', 1)",
          );
          migrate(db, { migrationsFolder: forward });
          sqlite.exec(
            "INSERT INTO queued_message (id, conversationId, content, createdAt) VALUES ('queued', 'build', 'Next turn', 2)",
          );
          migrate(db, { migrationsFolder: forward });
          expect(
            sqlite.prepare('SELECT content, deliverAfterStop, error FROM queued_message').all(),
          ).toEqual([{ content: 'Next turn', deliverAfterStop: 0, error: null }]);
          sqlite.exec(
            "UPDATE queued_message SET deliverAfterStop = 1, error = 'Task cannot accept a message'",
          );
          migrate(db, { migrationsFolder: forward });
          expect(
            sqlite.prepare('SELECT deliverAfterStop, error FROM queued_message').get(),
          ).toEqual({
            deliverAfterStop: 1,
            error: 'Task cannot accept a message',
          });
          sqlite.exec("DELETE FROM build WHERE id = 'build'");
          expect(sqlite.prepare('SELECT * FROM queued_message').all()).toEqual([]);
          expect(
            sqlite
              .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
              .all(),
          ).toEqual(EXPECTED_TRIGGERS);
        },
        { foreignKeys: true },
      );
    },
  );

  test('the runner auto-dispatch migration keeps every machine and drops the manual-only and concurrency settings', () => {
    withSqlite('cairn-runner-auto-dispatch-', (sqlite, directory) => {
      migrateUpTo(sqlite, directory, '0254_machine_failover_overflow');
      sqlite.pragma('foreign_keys = OFF');
      const insert = sqlite.prepare(
        "INSERT INTO machine (id, teamId, name, online, autoDispatch, maxConcurrency) VALUES (?, 'team', ?, 1, ?, ?)",
      );
      insert.run('macbook', 'MacBook Pro', 0, null);
      insert.run('mini', 'Mac mini', 1, 2);
      migrateAll(sqlite);
      const columns = (
        sqlite.prepare('PRAGMA table_info(machine)').all() as { name: string }[]
      ).map((column) => column.name);
      expect(columns).not.toContain('autoDispatch');
      expect(columns).not.toContain('maxConcurrency');
      expect(sqlite.prepare('SELECT id, name FROM machine ORDER BY id').all()).toEqual([
        { id: 'macbook', name: 'MacBook Pro' },
        { id: 'mini', name: 'Mac mini' },
      ]);
    });
  });

  test('upgrading drops step git keys whose step is not running and keeps every other key', () => {
    withSqlite('cairn-step-git-key-', (sqlite, directory) => {
      migrateUpTo(sqlite, directory, '0179_github_connection_device_grant');
      sqlite.prepare("INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1)").run();
      const insertStep = sqlite.prepare(
        'INSERT INTO step (id, buildId, kind, status, createdAt) VALUES (?, ?, ?, ?, ?)',
      );
      insertStep.run('running', 'build', 'session', 'claimed', 1);
      insertStep.run('finished', 'build', 'session', 'done', 1);
      insertStep.run('released', 'build', 'session', 'pending', 1);
      const insertKey = sqlite.prepare(
        `INSERT INTO api_key (id, teamId, name, gitAccess, mcpAccess, toolGrants, keyHash, masked, createdAt)
         VALUES (?, 'team', ?, 1, 0, '{"read":[],"write":[]}', ?, 'cairn_x…', 1)`,
      );
      insertKey.run('k-running', 'git-step-running', 'h1');
      insertKey.run('k-finished', 'git-step-finished', 'h2');
      insertKey.run('k-released', 'git-step-released', 'h3');
      insertKey.run('k-gone', 'git-step-deleted-long-ago', 'h4');
      insertKey.run('k-user', 'LAPTOP', 'h5');
      insertKey.run('k-unnamed', null, 'h6');
      migrateUpTo(sqlite, directory, PRE_RETIRE_STEP_TAG);
      const ids = () =>
        sqlite
          .prepare('SELECT id FROM api_key ORDER BY id')
          .all()
          .map((row) => (row as { id: string }).id);
      expect(ids()).toEqual(['k-running', 'k-unnamed', 'k-user']);
      sqlite.prepare("UPDATE step SET status = 'claimed' WHERE id = 'released'").run();
      insertKey.run('k-released', 'git-step-released', 'h3');
      sqlite.prepare("UPDATE step SET status = 'failed' WHERE id = 'running'").run();
      expect(ids()).toEqual(['k-released', 'k-unnamed', 'k-user']);
      sqlite.prepare("DELETE FROM step WHERE id = 'released'").run();
      expect(ids()).toEqual(['k-unnamed', 'k-user']);
    });
  });

  test('the upgrade labels stored ci-fix, merge-conflict and rework steps so their prompts fold', () => {
    withSqlite('cairn-step-prompt-origin-', (sqlite, directory) => {
      const cut = journal.entries.findIndex((entry) => entry.tag.endsWith('_step_prompt_origin'));
      const previous = journal.entries[cut - 1];
      if (previous === undefined) throw new Error('the step prompt origin migration has no base');
      migrateUpTo(sqlite, directory, previous.tag);
      const insert = sqlite.prepare(
        "INSERT INTO step (id, buildId, kind, status, prompt, createdAt) VALUES (?, 'build', 'session', 'done', ?, 1)",
      );
      insert.run(
        'prepush',
        '[ci-fix] Local pre-push hook rejected the closing push (round 2/3).\n\n[prepush] node scripts/a.mjs\nexit 1',
      );
      insert.run(
        'prepush-pr',
        historicalCiFixPrompt(12, null, 1, [
          { name: 'local pre-push hook', conclusion: 'failure', summary: null },
        ]),
      );
      insert.run(
        'checks',
        historicalCiFixPrompt(12, 'https://github.com/o/r/pull/12', 3, [
          { name: 'lint', conclusion: 'failure', summary: 'a/b: 2 errors' },
        ]),
      );
      insert.run('conflict', historicalMergeConflictPrompt(12, 'main', 2));
      insert.run('rework', `${SESSION_REWORK_BRIEF}\n\n哪个分支`);
      insert.run('owner', '[ci-fix] 这一轮为什么失败');
      insert.run('none', null);
      migrateUpTo(sqlite, directory, PRE_RETIRE_STEP_TAG);
      const origins = Object.fromEntries(
        (
          sqlite.prepare('SELECT id, promptOrigin FROM step ORDER BY id').all() as {
            id: string;
            promptOrigin: string | null;
          }[]
        ).map((row) => [row.id, row.promptOrigin === null ? null : JSON.parse(row.promptOrigin)]),
      );
      expect(origins).toEqual({
        checks: { kind: 'ci-fix', trigger: 'ci-checks', round: 3, roundsMax: 3 },
        conflict: { kind: 'merge-conflict', round: 2, roundsMax: 2 },
        none: null,
        owner: null,
        prepush: { kind: 'ci-fix', trigger: 'pre-push', round: 2, roundsMax: 3 },
        'prepush-pr': { kind: 'ci-fix', trigger: 'pre-push', round: 1, roundsMax: 3 },
        rework: { kind: 'rework' },
      });
    });
  });

  test('existing active self-issue tasks are recorded open, so the first sweep never reopens a hand-closed issue', () => {
    withSqlite(
      'task-issue-sync-migration-',
      (sqlite, directory) => {
        migrateUpTo(sqlite, directory, '0128_needs_input_phase');
        sqlite.exec(`
          INSERT INTO team (id, name, createdAt) VALUES ('t', 'T', 1);
          INSERT INTO project (id, name, teamId, repoKind, githubRepo) VALUES ('p', 'P', 't', 'github', 'octo/demo');
        `);
        const insert = sqlite.prepare(
          `INSERT INTO todo (id, teamId, projectId, title, phase, phaseAt, seqNum, sourceKind, sourceRef, archivedAt)
           VALUES (?, 't', 'p', 'x', ?, 1, ?, ?, ?, ?)`,
        );
        insert.run('active', 'building', 1, 'github-issue-self', 'github:octo/demo#1', null);
        insert.run('failed', 'failed', 2, 'github-issue-self', 'github:octo/demo#2', null);
        insert.run('cancelled', 'closed', 3, 'github-issue-self', 'github:octo/demo#3', null);
        insert.run('archived', 'todo', 4, 'github-issue-self', 'github:octo/demo#4', 5);
        insert.run('done', 'done', 5, 'github-issue-self', 'github:octo/demo#5', null);
        insert.run('pending', 'todo', 6, 'github-issue-self', null, null);
        insert.run('imported', 'todo', 7, 'github-issue', 'github:octo/demo#7', null);
        registerStepWriterGeneration(sqlite);
        migrate(drizzle(sqlite), { migrationsFolder: MIGRATIONS_FOLDER });
        const states = Object.fromEntries(
          (
            sqlite.prepare('SELECT id, issueState FROM todo').all() as {
              id: string;
              issueState: string | null;
            }[]
          ).map((row) => [row.id, row.issueState]),
        );
        expect(states).toEqual({
          active: 'open',
          failed: 'open',
          cancelled: null,
          archived: null,
          done: null,
          pending: null,
          imported: null,
        });
      },
      { filename: 'cairn.db' },
    );
  });

  test('upgrading from 0057 preserves ambiguous legacy zeros instead of guessing their provenance', () => {
    const cut = journal.entries.findIndex(
      (entry) => entry.tag === '0058_token_usage_cost_nullable',
    );
    expect(cut).toBeGreaterThan(0);
    expect(journal.entries[cut - 1]?.tag).toBe('0057_github_connection_refresh');
    withSqlite(
      'cairn-1847-migrations-',
      (sqlite, directory) => {
        const db = drizzle(sqlite, { schema });
        migrate(db, {
          migrationsFolder: migrationsThrough(directory, '0057_github_connection_refresh'),
        });
        expect(sqlite.prepare('PRAGMA table_info(token_usage)').all()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ name: 'costTotal', notnull: 1, dflt_value: '0' }),
          ]),
        );
        const { teamId, userId } = insertLegacyUserAndTeam(sqlite, {
          userId: 'user-legacy',
          teamId: 'team-legacy',
        });
        sqlite
          .prepare('INSERT INTO project (id, teamId, name) VALUES (?, ?, ?)')
          .run('project-old-cost', teamId, 'Legacy');
        sqlite
          .prepare(
            'INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run('todo-old-cost', teamId, 'project-old-cost', 'Legacy', 1, 1);
        sqlite
          .prepare(
            'INSERT INTO build (id, todoId, withPlan, triggerSource, createdAt) VALUES (?, ?, ?, ?, ?)',
          )
          .run('build-old-cost', 'todo-old-cost', 0, 'user', 1);
        sqlite
          .prepare(
            'INSERT INTO provider (id, teamId, kind, providerId, label, baseUrl, api, authHeader, compat, models, createdBy, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            'provider-old-cost',
            teamId,
            'custom',
            'old-gw',
            'Old',
            'http://127.0.0.1:9/v1',
            'openai-completions',
            1,
            JSON.stringify({ supportsDeveloperRole: false }),
            JSON.stringify([
              {
                id: 'priced',
                name: 'Priced',
                cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
              },
            ]),
            userId,
            1,
            1,
          );
        sqlite
          .prepare('INSERT INTO token_usage (buildId, model, input, output) VALUES (?, ?, ?, ?)')
          .run('build-old-cost', 'old-gw/priced', 1000, 2000);
        sqlite
          .prepare('INSERT INTO token_usage (buildId, model, input, output) VALUES (?, ?, ?, ?)')
          .run('build-old-cost', 'old-gw/unknown', 1000, 2000);
        const selectLegacyUsage = () =>
          sqlite
            .prepare(
              'SELECT buildId, model, input, output, costInput, costOutput, costCacheRead, costCacheWrite, costTotal FROM token_usage ORDER BY buildId, model',
            )
            .all();
        const before = selectLegacyUsage();
        expect(before).toHaveLength(2);
        for (const row of before)
          expect(row).toMatchObject({
            costInput: 0,
            costOutput: 0,
            costCacheRead: 0,
            costCacheWrite: 0,
            costTotal: 0,
          });
        migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
        expect(sqlite.prepare('PRAGMA table_info(token_usage)').all()).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: 'costTotal', notnull: 0 })]),
        );
        backfillTokenUsageCost(db);
        backfillTokenUsageCost(db);
        expect(selectLegacyUsage()).toEqual(before);
      },
      { memory: true, foreignKeys: true },
    );
  });

  test('upgrading past 0310_retire_step_tables preserves historical tool_result rows without FK violations', () => {
    withSqlite(
      'cairn-tool-result-fk-',
      (sqlite, directory) => {
        migrateUpTo(sqlite, directory, PRE_RETIRE_STEP_TAG);
        const { teamId } = insertLegacyUserAndTeam(sqlite, {
          userId: 'user-tr',
          teamId: 'team-tr',
        });
        sqlite
          .prepare('INSERT INTO project (id, teamId, name) VALUES (?, ?, ?)')
          .run('proj-tr', teamId, 'Proj');
        sqlite
          .prepare(
            'INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run('todo-tr', teamId, 'proj-tr', 'Todo', 1, 1);
        sqlite
          .prepare(
            'INSERT INTO build (id, todoId, withPlan, triggerSource, createdAt) VALUES (?, ?, ?, ?, ?)',
          )
          .run('build-tr', 'todo-tr', 0, 'user', 1);
        sqlite
          .prepare('INSERT INTO step (id, buildId, kind, status, createdAt) VALUES (?, ?, ?, ?, ?)')
          .run('step-tr', 'build-tr', 'session', 'done', 1);
        sqlite
          .prepare(
            'INSERT INTO tool_result (id, threadId, stepId, toolName, body, createdAt) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run('tr-1', 'thread-tr', 'step-tr', 'bash', 'hello world', 1234);

        migrateAll(sqlite);

        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
        expect(sqlite.prepare('PRAGMA foreign_key_list(tool_result)').all()).toEqual([]);
        expect(
          sqlite
            .prepare('SELECT id, threadId, stepId, toolName, body, createdAt FROM tool_result')
            .all(),
        ).toEqual([
          {
            id: 'tr-1',
            threadId: 'thread-tr',
            stepId: 'step-tr',
            toolName: 'bash',
            body: 'hello world',
            createdAt: 1234,
          },
        ]);
        expect(sqlite.prepare('PRAGMA index_list(tool_result)').all()).toEqual(
          expect.arrayContaining([expect.objectContaining({ name: 'tool_result_thread_idx' })]),
        );
      },
      { memory: true, foreignKeys: true },
    );
  });

  test('no live SQLite table carries a dangling foreign key to a dropped table', () => {
    withSqlite(
      'cairn-no-dangling-fks-',
      (sqlite) => {
        migrateAll(sqlite);
        const tables = new Set(
          (
            sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
              name: string;
            }[]
          ).map((r) => r.name),
        );
        const dangling: { table: string; from: string; target: string }[] = [];
        for (const table of tables) {
          const fks = sqlite.prepare(`PRAGMA foreign_key_list("${table}")`).all() as {
            from: string;
            table: string;
          }[];
          for (const fk of fks) {
            if (!tables.has(fk.table)) {
              dangling.push({ table, from: fk.from, target: fk.table });
            }
          }
        }
        expect(dangling).toEqual([]);
      },
      { memory: true, foreignKeys: true },
    );
  });
});
