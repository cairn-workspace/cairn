import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, onTestFinished } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase, openDbWithHandle } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { taskModel } from '../src/services/conversation-model.js';
import { resolveWorkerRoute } from '../src/services/oar-worker-dispatch.js';
import { listRoutingSettings } from '../src/services/routing-rules.js';
import { writeTopModels } from '../src/services/top-models.js';
import { bootServer, postProject, seedRoute, type TestServer } from './helpers.js';

const DELETE_ROUTES_TAG = '0346_delete_task_review_routes';
const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function seedKeyedProvider(s: TestServer, providerId: string, modelId: string): void {
  s.db
    .insert(schema.provider)
    .values({
      id: `prov-${providerId}`,
      teamId: s.team.id,
      kind: 'custom',
      providerId,
      label: providerId,
      baseUrl: `https://${providerId}.example.test/v1`,
      api: 'openai-completions',
      authHeader: true,
      compat: {},
      models: [{ id: modelId, name: modelId }],
      apiKeyCipher: s.secretBox.seal(`key-${providerId}`),
      createdBy: s.user.id,
      createdAt: 1,
      updatedAt: 1,
    })
    .run();
}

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

describe('a task with no model of its own runs on the first 常用模型', () => {
  it('the task model and the dispatched run both take the first frequent model, not the Coordinator model', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    seedKeyedProvider(s, 'relay-a', 'model-a');
    seedKeyedProvider(s, 'relay-b', 'model-b');
    seedRoute(s, 'coordinator', { provider: 'relay-b', modelId: 'model-b' });
    writeTopModels(s.db, s.team.id, [
      { provider: 'relay-a', modelId: 'model-a', thinkingLevel: null },
      { provider: 'relay-b', modelId: 'model-b', thinkingLevel: null },
    ]);
    const projectId = await postProject(s.app, 'frequent-first');
    s.db
      .insert(schema.todo)
      .values({
        id: 'todo-frequent-first',
        teamId: s.team.id,
        projectId,
        title: 'Frequent model first',
        phaseAt: 1,
        seqNum: 1,
      })
      .run();

    expect(resolveWorkerRoute(s.db, s.team.id)).toEqual({
      runtime: 'pi',
      model: 'relay-a/model-a',
    });
    expect(taskModel(s.db, s.team.id, 'todo-frequent-first')).toMatchObject({
      choice: null,
      next: { provider: 'relay-a', modelId: 'model-a' },
      projectDefault: { provider: 'relay-a', modelId: 'model-a' },
    });
  });

  it('the upgrade deletes stored task and review routes and keeps the Coordinator rule', () => {
    const dir = makeTestTempDir('delete-task-review-routes-');
    onTestFinished(() => {
      releaseTestTempDir(dir);
    });
    const path = join(dir, 'server.db');
    const source = new Database(path);
    source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
    migrateDatabase(drizzle(source, { schema }), source, migrationsBefore(dir, DELETE_ROUTES_TAG));
    source.prepare("INSERT INTO team (id, name, createdAt) VALUES ('team-a', 'A', 1)").run();
    const rule = source.prepare(
      'INSERT INTO routing_rule (id, teamId, use, provider, modelId, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, 1, 1)',
    );
    rule.run('rule-coordinator', 'team-a', 'coordinator', 'relay-b', 'model-b');
    rule.run('rule-task', 'team-a', 'session', 'relay-b', 'model-b');
    rule.run('rule-review', 'team-a', 'review', 'relay-c', 'model-c');
    source.close();

    const { db, sqlite } = openDbWithHandle(path);
    try {
      expect(sqlite.prepare('SELECT id, use FROM routing_rule ORDER BY id').all()).toEqual([
        { id: 'rule-coordinator', use: 'coordinator' },
      ]);
      expect(listRoutingSettings(db, 'team-a').rules.map((entry) => entry.use)).toEqual([
        'coordinator',
      ]);
    } finally {
      sqlite.close();
    }
  });
});
