import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { describe, expect, onTestFinished, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { migrateAll, migrateUpTo } from './migrate-helpers.js';

const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')) as {
  entries: { idx: number; tag: string; when: number }[];
};

// The step tables are physically dropped by `0310_retire_step_tables`; migrations
// that still assert `step` row behaviour must stop just before it.
const RETIRE_STEP_TAG = journal.entries.find((entry) =>
  entry.tag.endsWith('_retire_step_tables'),
)?.tag;
const PRE_RETIRE_STEP_TAG =
  journal.entries[journal.entries.findIndex((entry) => entry.tag === RETIRE_STEP_TAG) - 1]?.tag ??
  '';

function findTag(suffix: string): { tag: string; prevTag: string } {
  const index = journal.entries.findIndex((entry) => entry.tag.endsWith(suffix));
  expect(index, `missing migration ${suffix}`).toBeGreaterThan(0);
  return {
    tag: journal.entries[index]?.tag ?? '',
    prevTag: journal.entries[index - 1]?.tag ?? '',
  };
}

function tableNames(sqlite: Database.Database): string[] {
  return sqlite
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((row) => (row as { name: string }).name);
}

function columnNames(sqlite: Database.Database, table: string): string[] {
  return sqlite
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => (row as { name: string }).name);
}

function withMigratedDb(
  prefix: string,
  prevTag: string | null,
  fn: (sqlite: Database.Database, directory: string) => void,
  foreignKeys = false,
): void {
  const directory = makeTestTempDir(prefix);
  const sqlite = new Database(join(directory, 'db.sqlite'));
  try {
    if (foreignKeys) sqlite.pragma('foreign_keys = ON');
    if (prevTag !== null) migrateUpTo(sqlite, directory, prevTag);
    fn(sqlite, directory);
  } finally {
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

const DEAD_TABLES = [
  'branch_sync',
  'chief_summary',
  'chief_report',
  'retro_proposal',
  'job_application',
  'harness_eval_attempts',
  'harness_profile',
  'thread_conversation',
  'thread_entry',
  'legacy_agent_backup',
  'legacy_todo_assignment_backup',
  'legacy_chief_agent_backup',
  'legacy_routing_rule_adoption_backup',
  'coordinator_conversation',
];

const DEAD_COLUMNS: [string, string[]][] = [
  ['todo', ['snoozedUntil', 'snoozeMode']],
  ['browser_session', ['relayScope']],
  ['pairing_grant', ['relayScope']],
  ['machine', ['enabledRuntimes']],
  ['routing_rule', ['tools', 'mcpServers', 'skillsAllowlist', 'defaultSkill', 'secrets']],
  [
    'team',
    [
      'namedPrompts',
      'coAuthorTrailer',
      'requestInstructorReview',
      'firstPrReportPromptEnabled',
      'firstPrReportPromptDismissedAt',
      'firstPrReportPromptFirstPrAt',
      'firstPrReportPromptFirstPrNumber',
    ],
  ],
  ['gate_state', ['policy']],
];

describe('retired schema migrations', () => {
  test('fresh migration builds a database free of all retired tables and columns', () => {
    withMigratedDb('cairn-retire-fresh-', null, (sqlite) => {
      migrateAll(sqlite);
      const tables = tableNames(sqlite);
      for (const table of DEAD_TABLES) expect(tables).not.toContain(table);
      for (const [table, cols] of DEAD_COLUMNS) {
        const present = columnNames(sqlite, table);
        for (const col of cols) expect(present).not.toContain(col);
      }
      expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    });
  });

  test('retire_branch_sync drops branch_sync while keeping builds', () => {
    const { prevTag } = findTag('_retire_branch_sync');
    withMigratedDb('cairn-retire-branch-sync-', prevTag, (sqlite) => {
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('retained', 'Retained', 1)");
      sqlite.exec(
        "INSERT INTO project (id, teamId, name) VALUES ('project', 'retained', 'Project')",
      );
      sqlite.exec("INSERT INTO machine (id, teamId, name) VALUES ('box', 'retained', 'Box')");
      sqlite.exec(
        "INSERT INTO todo (id, teamId, projectId, title, phase, phaseAt, seqNum) VALUES ('task', 'retained', 'project', 'Task', 'building', 42, 1)",
      );
      sqlite.exec(
        "INSERT INTO build (id, todoId, withPlan, triggerSource, createdAt) VALUES ('build', 'task', 0, 'user', 20)",
      );
      sqlite.exec(
        "INSERT INTO branch_sync (id, buildId, machineId, teamId, directory, ref, `commit`, status, createdAt) VALUES ('sync', 'build', 'box', 'retained', '/repo', 'main', 'abc', 'pending', 1)",
      );
      migrateAll(sqlite);
      expect(sqlite.prepare('SELECT id, todoId, createdAt FROM build').all()).toEqual([
        { id: 'build', todoId: 'task', createdAt: 20 },
      ]);
      expect(tableNames(sqlite)).not.toContain('branch_sync');
    });
  });

  test('retire_chief_digest stops digest steps, drops chief_summary, and aborts cleanly on failure', () => {
    const { prevTag } = findTag('_retire_chief_digest');
    const seedDigest = (sqlite: Database.Database) => {
      sqlite.exec(`
        INSERT INTO user (id, displayName) VALUES ('user', 'Owner');
        INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1);
        INSERT INTO chief (id, userId, teamId, tz, createdAt)
          VALUES ('chief', 'user', 'team', 'Asia/Singapore', 1);
        INSERT INTO chief_thread (id, chiefId, userId, teamId, title, sessionId, sessionOpenedAt, createdAt, updatedAt)
          VALUES ('chief-digest-chief', 'chief', 'user', 'team', 'Digest', '', 1, 1, 1);
        INSERT INTO chief_summary (threadId, summary, coveredThroughId, coveredAt, coveredRowid, compactedMessages, generation, updatedAt)
          VALUES ('thread', 'a stored summary', 'm9', 1, 9, 20, 1, 1);
        INSERT INTO step (id, buildId, kind, status, createdAt)
          VALUES ('digest-pending', 'chief-digest-chief', 'chief', 'pending', 1);
        INSERT INTO step (id, buildId, kind, status, claimedAt, createdAt)
          VALUES ('digest-claimed', 'chief-digest-chief', 'chief', 'claimed', 1, 1);
        INSERT INTO step (id, buildId, kind, status, createdAt)
          VALUES ('other-thread', 'chief-main', 'chief', 'pending', 1);
        INSERT INTO routing_rule (id, teamId, \`use\`, provider, modelId, createdAt, updatedAt)
          VALUES ('digest-route', 'team', 'digest', 'openai-codex', 'gpt-6.1-sol', 1, 1);
        INSERT INTO routing_rule (id, teamId, \`use\`, provider, modelId, createdAt, updatedAt)
          VALUES ('coordinator-route', 'team', 'coordinator', 'openai-codex', 'gpt-6.1-sol', 1, 1);
      `);
    };

    withMigratedDb(
      'cairn-retire-chief-digest-',
      prevTag,
      (sqlite, directory) => {
        seedDigest(sqlite);
        migrateUpTo(sqlite, directory, PRE_RETIRE_STEP_TAG);
        expect(tableNames(sqlite)).not.toContain('chief_summary');
        for (const kept of ['chief', 'chief_thread', 'chief_message', 'chief_turn_usage']) {
          expect(tableNames(sqlite)).toContain(kept);
        }
        expect(
          sqlite.prepare("SELECT id, status FROM step WHERE id LIKE 'digest-%' ORDER BY id").all(),
        ).toEqual([
          { id: 'digest-claimed', status: 'stopped' },
          { id: 'digest-pending', status: 'stopped' },
        ]);
        expect(
          sqlite
            .prepare("SELECT id, status FROM step WHERE id NOT LIKE 'digest-%' ORDER BY id")
            .all(),
        ).toEqual([{ id: 'other-thread', status: 'pending' }]);
        expect(sqlite.prepare('SELECT id FROM routing_rule ORDER BY id').all()).toEqual([
          { id: 'coordinator-route' },
        ]);
        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      },
      true,
    );

    withMigratedDb(
      'cairn-retire-chief-digest-abort-',
      prevTag,
      (sqlite, directory) => {
        seedDigest(sqlite);
        sqlite.exec('DROP TABLE chief_summary');
        expect(() => migrateUpTo(sqlite, directory, PRE_RETIRE_STEP_TAG)).toThrow();
        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      },
      true,
    );
  });

  test('retire_chief_report drops chief_report and retro_proposal, keeping history and aborting atomically on failure', () => {
    const { prevTag } = findTag('_retire_chief_report');
    const seedReport = (sqlite: Database.Database) => {
      sqlite.exec(`
        INSERT INTO user (id, displayName) VALUES ('user', 'Owner');
        INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1);
        INSERT INTO project (id, teamId, name) VALUES ('project', 'team', 'Project');
        INSERT INTO todo (id, teamId, projectId, title, spec, phaseAt, seqNum)
          VALUES ('todo', 'team', 'project', 'Todo', '', 1, 1);
        INSERT INTO chief (id, userId, teamId, tz, createdAt)
          VALUES ('chief', 'user', 'team', 'Asia/Singapore', 1);
        INSERT INTO chief_thread (id, chiefId, userId, teamId, title, sessionId, sessionOpenedAt, createdAt, updatedAt)
          VALUES ('thread', 'chief', 'user', 'team', 'Coordinator', '', 1, 1, 1);
        INSERT INTO chief_message (id, threadId, role, content, createdAt)
          VALUES ('chief-report-old', 'thread', 'system', '{"kind":"chief_daily_report"}', 1);
        INSERT INTO chief_report (id, chiefId, teamId, day, threadId, status, attempts, createdAt)
          VALUES ('old-report', 'chief', 'team', '2026-11-15', 'thread', 'posted', 1, 1);
        INSERT INTO retro_proposal (id, reportId, teamId, projectId, title, what, why, safeguard, sourceKind, sourceId, sourceLabel, status, createdAt)
          VALUES ('old-retro', 'old-report', 'team', 'project', 'T', 'W', 'Y', 'S', 'intake', 'x', 'l', 'draft', 1);
      `);
    };

    withMigratedDb(
      'cairn-retire-chief-report-',
      prevTag,
      (sqlite) => {
        seedReport(sqlite);
        migrateAll(sqlite);
        expect(tableNames(sqlite)).not.toContain('chief_report');
        expect(tableNames(sqlite)).not.toContain('retro_proposal');
        expect(sqlite.prepare('SELECT id FROM todo').all()).toEqual([{ id: 'todo' }]);
        expect(sqlite.prepare('SELECT id FROM chief_message ORDER BY id').all()).toEqual([
          { id: 'chief-report-old' },
        ]);
        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      },
      true,
    );

    withMigratedDb(
      'cairn-retire-chief-report-abort-',
      prevTag,
      (sqlite) => {
        seedReport(sqlite);
        sqlite.exec('DROP TABLE chief_report');
        expect(() => migrateAll(sqlite)).toThrow();
        expect(tableNames(sqlite)).toContain('retro_proposal');
        expect(sqlite.prepare('SELECT id FROM retro_proposal').all()).toEqual([
          { id: 'old-retro' },
        ]);
        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      },
      true,
    );
  });

  test('retire connect relay drops relayScope columns and preserves sessions and grants', () => {
    const { prevTag } = findTag('_magical_kulan_gath');
    withMigratedDb(
      'cairn-retire-relay-',
      prevTag,
      (sqlite) => {
        sqlite.exec(`
          INSERT INTO user (id, displayName) VALUES ('user', 'Owner');
          INSERT INTO team (id, name, createdAt) VALUES ('team', 'Team', 1);
          INSERT INTO paired_device (id, teamId, name, tokenHash, masked, createdAt)
            VALUES ('device', 'team', 'phone', 'hash', '…', 1);
          INSERT INTO pairing_grant (id, codeHash, relayScope, expiresAt, createdAt)
            VALUES ('grant', 'code', 'install:1', 9, 1);
          INSERT INTO browser_session (id, tokenHash, kind, deviceId, relayScope, expiresAt, createdAt)
            VALUES ('session', 'tok', 'device', 'device', 'install:1', 9, 1);
        `);
        migrateAll(sqlite);
        expect(columnNames(sqlite, 'browser_session')).not.toContain('relayScope');
        expect(columnNames(sqlite, 'pairing_grant')).not.toContain('relayScope');
        expect(
          sqlite.prepare('SELECT id, tokenHash, kind, deviceId FROM browser_session').all(),
        ).toEqual([{ id: 'session', tokenHash: 'tok', kind: 'device', deviceId: 'device' }]);
        expect(sqlite.prepare('SELECT id, codeHash, expiresAt FROM pairing_grant').all()).toEqual([
          { id: 'grant', codeHash: 'code', expiresAt: 9 },
        ]);
        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      },
      true,
    );
  });

  test('retire dead tables drops obsolete tables/columns and keeps live rows', () => {
    const { prevTag } = findTag('_adorable_shiva');
    const seedDead = (sqlite: Database.Database) => {
      sqlite.exec(`
        INSERT INTO user (id, displayName) VALUES ('user', 'Owner');
        INSERT INTO team (id, name, createdAt, coAuthorTrailer, firstPrReportPromptEnabled, firstPrReportPromptFirstPrNumber)
          VALUES ('team', 'Team', 1, 0, 1, 42);
        INSERT INTO machine (id, teamId, name, online, enabledRuntimes, maxConcurrent)
          VALUES ('machine', 'team', 'box', 1, '["pi","claude-code"]', 4);
        INSERT INTO routing_rule (id, teamId, \`use\`, provider, modelId, tools, secrets, requiredCapabilities, createdAt, updatedAt)
          VALUES ('route', 'team', 'coordinator', 'openai-codex', 'gpt-6.1-sol', '["exec"]', '["TOKEN"]', '["git"]', 1, 1);
        INSERT INTO harness_profile (id, teamId, createdAt, updatedAt)
          VALUES ('profile', 'team', 1, 1);
        INSERT INTO harness_eval_attempts (id, repo, pr, patchDigest, workerId, state, deadlineAt, createdAt)
          VALUES ('attempt', 'repo', 1, 'digest', 'worker', 'done', 1, 1);
        INSERT INTO thread_conversation (threadId, storeId, conversationId, updatedAt)
          VALUES ('thread', 'store', 'conversation', 1);
        INSERT INTO thread_entry (messageId, threadId, conversationId, entryId)
          VALUES ('message', 'thread', 'conversation', 'entry');
        INSERT INTO legacy_agent_backup DEFAULT VALUES;
      `);
    };

    withMigratedDb(
      'cairn-retire-dead-tables-',
      prevTag,
      (sqlite) => {
        seedDead(sqlite);
        migrateAll(sqlite);
        expect(sqlite.prepare('SELECT id, plan FROM team').all()).toEqual([
          { id: 'team', plan: 'free' },
        ]);
        expect(sqlite.prepare('SELECT id, online FROM machine').all()).toEqual([
          { id: 'machine', online: 1 },
        ]);
        expect(
          sqlite.prepare('SELECT id, `use`, requiredCapabilities FROM routing_rule').all(),
        ).toEqual([{ id: 'route', use: 'coordinator', requiredCapabilities: '["git"]' }]);
        expect(tableNames(sqlite)).not.toContain('coordinator_conversation');
        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      },
      true,
    );

    withMigratedDb(
      'cairn-retire-dead-tables-abort-',
      prevTag,
      (sqlite) => {
        seedDead(sqlite);
        sqlite.exec('DROP TABLE harness_profile');
        expect(() => migrateAll(sqlite)).toThrow();
        expect(sqlite.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
      },
      true,
    );
  });

  test('retire_job_applications drops job_application while keeping team and user rows', () => {
    const { prevTag } = findTag('_retire_job_applications');
    withMigratedDb('cairn-retire-job-applications-', prevTag, (sqlite) => {
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('retained', 'Retained', 1)");
      sqlite.exec("INSERT INTO user (id, displayName) VALUES ('u1', 'Owner')");
      sqlite.exec(
        "INSERT INTO job_application (userId, document) VALUES ('u1', '{\"fields\":{}}')",
      );
      migrateAll(sqlite);
      expect(tableNames(sqlite)).not.toContain('job_application');
      expect(sqlite.prepare('SELECT id, name FROM team').all()).toEqual([
        { id: 'retained', name: 'Retained' },
      ]);
      expect(sqlite.prepare('SELECT id FROM user').all()).toEqual([{ id: 'u1' }]);
    });
  });

  test('retire_merge_policy drops team.namedPrompts and gate_state.policy while keeping rows', () => {
    const { prevTag } = findTag('_retire_merge_policy');
    withMigratedDb('cairn-retire-merge-policy-', prevTag, (sqlite) => {
      sqlite.exec(
        "INSERT INTO team (id, name, createdAt, namedPrompts) VALUES ('retained', 'Retained', 1, '{\"review\":\"be strict\"}')",
      );
      sqlite.exec(
        "INSERT INTO project (id, teamId, name) VALUES ('project', 'retained', 'Project')",
      );
      sqlite.exec(
        "INSERT INTO todo (id, teamId, projectId, title, phase, phaseAt, seqNum) VALUES ('task', 'retained', 'project', 'Task', 'review', 42, 1)",
      );
      sqlite.exec(
        "INSERT INTO build (id, todoId, withPlan, triggerSource, createdAt) VALUES ('build', 'task', 0, 'user', 20)",
      );
      sqlite.exec(
        "INSERT INTO gate_state (buildId, ready, policy, blockers, evaluatedAt) VALUES ('build', 0, '{\"mergePolicy\":\"human\"}', '[]', 30)",
      );
      migrateAll(sqlite);
      expect(sqlite.prepare('SELECT id, name FROM team').all()).toEqual([
        { id: 'retained', name: 'Retained' },
      ]);
      expect(sqlite.prepare('SELECT buildId, ready FROM gate_state').all()).toEqual([
        { buildId: 'build', ready: 0 },
      ]);
      expect(columnNames(sqlite, 'team')).not.toContain('namedPrompts');
      expect(columnNames(sqlite, 'gate_state')).not.toContain('policy');
    });
  });

  test('retire_todo_snooze drops snoozedUntil and snoozeMode and keeps todo rows', () => {
    const { prevTag } = findTag('_retire_todo_snooze');
    withMigratedDb('cairn-retire-snooze-', prevTag, (sqlite) => {
      sqlite.exec("INSERT INTO team (id, name, createdAt) VALUES ('retained', 'Retained', 1)");
      sqlite.exec(
        "INSERT INTO project (id, teamId, name) VALUES ('project', 'retained', 'Project')",
      );
      sqlite.exec(
        "INSERT INTO todo (id, teamId, projectId, title, phase, phaseAt, seqNum, snoozedUntil, snoozeMode) VALUES ('task', 'retained', 'project', 'Task', 'done', 42, 1, 99, 'until')",
      );
      sqlite.exec(
        "INSERT INTO todo (id, teamId, projectId, title, phase, phaseAt, seqNum, snoozedUntil, snoozeMode) VALUES ('awake', 'retained', 'project', 'Awake', 'todo', 43, 2, NULL, NULL)",
      );
      migrateAll(sqlite);
      expect(sqlite.prepare('SELECT id, phase, phaseAt FROM todo ORDER BY seqNum').all()).toEqual([
        { id: 'task', phase: 'done', phaseAt: 42 },
        { id: 'awake', phase: 'todo', phaseAt: 43 },
      ]);
      expect(columnNames(sqlite, 'todo')).not.toContain('snoozedUntil');
      expect(columnNames(sqlite, 'todo')).not.toContain('snoozeMode');
    });
  });

  test('the upgrade removes notices of the retired stuck watchdog and keeps every other message', () => {
    const dir = makeTestTempDir('retire-watchdog-');
    onTestFinished(() => {
      releaseTestTempDir(dir);
    });
    const path = join(dir, 'server.db');
    const source = new Database(path);
    source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
    const entries = journal.entries;
    const retire = entries.findIndex(({ tag }) => tag === '0285_drop_retry_window');
    const kept = retire < 0 ? entries : entries.slice(0, retire);
    const prior = join(dir, 'prior');
    mkdirSync(join(prior, 'meta'), { recursive: true });
    writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
    for (const { tag } of kept) {
      copyFileSync(join(MIGRATIONS_FOLDER, `${tag}.sql`), join(prior, `${tag}.sql`));
    }
    migrateDatabase(drizzle(source, { schema }), source, prior);
    const message = (id: string, content: unknown) =>
      source
        .prepare(
          'INSERT INTO message (id, conversationId, role, content, createdAt) VALUES (?, ?, ?, ?, 1)',
        )
        .run(id, 'conv', 'system', JSON.stringify(content));
    message('silent-terminal', { kind: 'stall_notice', reason: 'silent_turn_terminal' });
    message('dead-terminal', { kind: 'stall_notice', reason: 'dead_turn_terminal_missing' });
    message('dead-requeued', { kind: 'stall_notice', reason: 'dead_turn_requeued' });
    message('stuck', { kind: 'server_notice', parts: [{ reason: 'watchdog_stuck' }] });
    message('plain', 'hello');
    const notification = (id: string, reason: string) =>
      source
        .prepare(
          "INSERT INTO notification (id, teamId, userId, type, entityId, entityRef, agentName, notice, createdAt) VALUES (?, 't', 'u', 'needs_you', 'e', '{}', 'a', ?, 1)",
        )
        .run(id, JSON.stringify({ kind: 'server_notice', parts: [{ reason }] }));
    notification('n-stuck', 'watchdog_repeated_failure');
    notification('n-kept', 'stall_local_merge_stalled');
    source.close();

    const { sqlite } = openDbWithHandle(path);
    try {
      expect(sqlite.prepare('SELECT id FROM message ORDER BY id').pluck().all()).toEqual([
        'dead-requeued',
        'plain',
      ]);
      expect(sqlite.prepare('SELECT id FROM notification ORDER BY id').pluck().all()).toEqual([
        'n-kept',
      ]);
      const columns = sqlite.prepare("SELECT name FROM pragma_table_info('build')").pluck().all();
      expect(columns).toContain('quotaResumeArmed');
      expect(columns).not.toContain('retryWindowStartedAt');
    } finally {
      sqlite.close();
    }
  });
});
