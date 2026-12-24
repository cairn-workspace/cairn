import Database from 'better-sqlite3';
import { afterEach, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { migrateAll, migrateUpTo } from './migrate-helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) releaseTestTempDir(dir);
});

test('0333 backfills worker session project ownership from todo latestBuildId', () => {
  const dir = makeTestTempDir('cairn-session-project-migration-');
  tempDirs.push(dir);
  const sqlite = new Database(':memory:');
  try {
    migrateUpTo(sqlite, dir, '0332_delete_server_subscriptions');
    expect(
      sqlite
        .prepare("SELECT name FROM pragma_table_info('session') WHERE name = 'projectId'")
        .all(),
    ).toHaveLength(0);

    sqlite
      .prepare('INSERT INTO team (id, name, createdAt) VALUES (?, ?, ?)')
      .run('team-1', 'Team', 1);
    sqlite
      .prepare('INSERT INTO project (id, name, teamId) VALUES (?, ?, ?)')
      .run('project-1', 'Project', 'team-1');
    sqlite
      .prepare(
        `INSERT INTO session (
          id, teamId, kind, runtime, status, runEpoch, nextGlobalSeq, epochCursors,
          checkpointEveryRecords, createdAt, updatedAt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('session-1', 'team-1', 'worker', 'pi', 'active', 1, 1, '{}', 1000, 1, 1);
    sqlite
      .prepare(
        `INSERT INTO todo (id, teamId, projectId, title, phaseAt, seqNum, latestBuildId)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('todo-1', 'team-1', 'project-1', 'Task', 1, 1, 'session-1');

    migrateAll(sqlite);

    expect(
      sqlite
        .prepare("SELECT name FROM pragma_table_info('session') WHERE name = 'projectId'")
        .all(),
    ).toHaveLength(1);
    expect(sqlite.prepare('SELECT projectId FROM session WHERE id = ?').get('session-1')).toEqual({
      projectId: 'project-1',
    });
    expect(
      sqlite
        .prepare(
          "SELECT `table`, `from`, `to`, on_delete FROM pragma_foreign_key_list('session') WHERE `from` = 'projectId'",
        )
        .all(),
    ).toEqual([{ table: 'project', from: 'projectId', to: 'id', on_delete: 'SET NULL' }]);
  } finally {
    sqlite.close();
  }
});
