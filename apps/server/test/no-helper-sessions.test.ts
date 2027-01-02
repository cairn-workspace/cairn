import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { defaultAppendSystemPromptLoader } from '../src/runtime/coordinator/oar-coordinator-supervisor/prompts.js';
import { buildOarAppendSystemPrompt } from '../src/runtime/oar/oar-control-plane-hooks.js';
import { bootServer } from './helpers.js';
import { migrateAll, migrateUpTo } from './migrate-helpers.js';

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

describe('a task has one worker and no helpers', () => {
  test('neither the Worker nor the Coordinator is told about helpers', async () => {
    const s = bootServer();
    try {
      const worker = buildOarAppendSystemPrompt(s.db, {
        teamId: s.team.id,
        agentId: null,
        projectId: null,
        workerRules: true,
      }).appendSystemPrompt;
      const coordinator = await defaultAppendSystemPromptLoader(s.db)({
        teamId: s.team.id,
        threadId: 'thread-no-helpers',
        projectId: null,
      });
      expect(worker).not.toMatch(/helper/i);
      expect(coordinator).not.toMatch(/helper/i);
    } finally {
      s.dispose();
    }
  });

  test('the command line has no helpers command and no helper option', () => {
    const args = readFileSync(
      new URL('../../../packages/shared/src/node/task-cli/args.ts', import.meta.url),
      'utf8',
    );
    expect(args).not.toMatch(/helper/i);
  });

  test('helpers that were still running before the update end, and finished ones stay as they were', () => {
    const dir = makeTestTempDir('no-helper-sessions');
    dirs.push(dir);
    const sqlite = new Database(':memory:');
    migrateUpTo(sqlite, dir, '0388_drop_top_models_organize');
    sqlite.prepare("INSERT INTO team (id, name, createdAt) VALUES ('t1','t',1)").run();
    const insert = sqlite.prepare(
      `INSERT INTO session (id, teamId, kind, runtime, status, runEpoch, nextGlobalSeq, epochCursors, createdAt, updatedAt, closedAt, queued_at)
       VALUES (?, 't1', ?, 'antigravity', ?, 1, 1, '{}', 1, 7, ?, ?)`,
    );
    insert.run('waiting', 'helper', 'opening', null, 5);
    insert.run('running', 'helper', 'active', null, null);
    insert.run('idle', 'helper', 'warm_idle', null, null);
    insert.run('failed', 'helper', 'failed', 3, null);
    insert.run('worker', 'worker', 'active', null, null);

    migrateAll(sqlite);

    expect(
      sqlite.prepare('SELECT id, status, closedAt, queued_at FROM session ORDER BY id').all(),
    ).toEqual([
      { id: 'failed', status: 'failed', closedAt: 3, queued_at: null },
      { id: 'idle', status: 'completed', closedAt: 7, queued_at: null },
      { id: 'running', status: 'interrupted', closedAt: 7, queued_at: null },
      { id: 'waiting', status: 'interrupted', closedAt: 7, queued_at: null },
      { id: 'worker', status: 'active', closedAt: null, queued_at: null },
    ]);
    sqlite.close();
  });
});
