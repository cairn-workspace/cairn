import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, onTestFinished, test } from 'vitest';
import { readyMachine } from '../../../packages/shared/test/fixtures/machine.js';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { MIGRATIONS_FOLDER, migrateDatabase } from '../src/db/client.js';
import * as schema from '../src/db/schema.js';
import { getModelSources } from '../src/services/providers/providers.js';
import { bootServer, issueApiKey, req } from './helpers.js';

const REMOVAL_TAG = '0279_remove_doubao_subscription';

type Row = Record<string, unknown>;

function migrationsBefore(dir: string, tag: string, name: string): string {
  const journal = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8'));
  const entries = journal.entries as { tag: string }[];
  const cut = entries.findIndex((entry) => entry.tag === tag);
  expect(cut).toBeGreaterThan(0);
  const kept = entries.slice(0, cut);
  const prior = join(dir, name);
  mkdirSync(join(prior, 'meta'), { recursive: true });
  writeFileSync(join(prior, 'meta/_journal.json'), JSON.stringify({ ...journal, entries: kept }));
  for (const entry of kept) {
    copyFileSync(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), join(prior, `${entry.tag}.sql`));
  }
  return prior;
}

const RETIRE_STEP_TAG = '0310_retire_step_tables';

function seed(sqlite: Database.Database): void {
  const json = (value: unknown) => JSON.stringify(value);
  const doubao = { provider: 'doubao', modelId: 'auto' };
  const relayOne = { provider: 'relay', modelId: 'one' };
  const relayTwo = { provider: 'relay', modelId: 'two' };
  const insert = (table: string, row: Row) => {
    const columns = Object.keys(row);
    sqlite
      .prepare(
        `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      )
      .run(...Object.values(row));
  };
  insert('team', { id: 'team-a', name: 'A', createdAt: 1 });
  insert('team', { id: 'team-b', name: 'B', createdAt: 1 });
  const rule = (id: string, use: string, provider: string, fallbackModels: unknown) =>
    insert('routing_rule', {
      id,
      teamId: 'team-a',
      use,
      provider,
      modelId: 'm',
      fallbackModels: fallbackModels === null ? null : json(fallbackModels),
      createdAt: 1,
      updatedAt: 1,
    });
  rule('rule-coordinator', 'coordinator', 'doubao', null);
  rule('rule-mixed', 'implementation', 'devin', [doubao, relayOne, doubao, relayTwo]);
  rule('rule-only-doubao', 'review', 'relay', [doubao]);
  rule('rule-clean', 'planning', 'relay', [relayTwo, relayOne]);
  const choice = (provider: string) => ({
    coordinator: { provider, modelId: 'm', thinkingLevel: null },
  });
  insert('project', {
    id: 'project-doubao',
    name: 'P1',
    teamId: 'team-a',
    modelOverrides: json(choice('doubao')),
  });
  insert('project', {
    id: 'project-devin',
    name: 'P2',
    teamId: 'team-a',
    modelOverrides: json(choice('devin')),
  });
  const top = (model: { provider: string; modelId: string }) => ({ ...model, thinkingLevel: null });
  insert('team_top_models', {
    teamId: 'team-a',
    models: json([top(relayTwo), top(doubao), top(relayOne)]),
    updatedAt: 1,
  });
  insert('team_top_models', { teamId: 'team-b', models: json([top(doubao)]), updatedAt: 1 });
  insert('doubao_subscription', { id: 'sub', teamId: 'team-a', label: 'Doubao', createdAt: 1 });
  const doubaoBlock = {
    kind: 'quota',
    providerId: 'doubao',
    reason: 'quota',
    firstAt: 1,
    lastAt: 1,
    attempts: 1,
  };
  const step = (id: string, fields: Row, quota: Row, subscription: Row | null = null) => {
    insert('step', { id, buildId: 'build', kind: 'build', createdAt: 1, ...fields });
    insert('step_quota', { stepId: id, ...quota });
    if (subscription !== null) insert('step_subscription', { stepId: id, ...subscription });
  };
  step(
    'step-parked',
    {
      status: 'waiting_quota',
      holdCount: 3,
      machineId: 'runner',
      targetMachineId: 'runner',
      routedFromMachineId: 'other',
      routedReason: 'busy',
      mcpGrant: json(['browser']),
    },
    {
      quotaBlock: json(doubaoBlock),
      fallback: json({ model: doubao, tried: [] }),
      ranModel: json(doubao),
    },
    { claudeSubscriptionId: 'claude-account' },
  );
  step(
    'step-held',
    { status: 'pending', holdReason: 'quota', holdUntil: 99, holdCount: 1 },
    { quotaBlock: json(doubaoBlock) },
  );
  step(
    'step-fallback',
    { status: 'pending' },
    { fallback: json({ model: doubao, tried: [] }), ranModel: json(relayOne) },
  );
  step(
    'step-finished',
    { status: 'done' },
    {
      quotaBlock: json(doubaoBlock),
      fallback: json({ model: doubao, tried: [] }),
      ranModel: json(doubao),
    },
  );
  step(
    'step-other-quota',
    { status: 'waiting_quota', holdCount: 2 },
    {
      quotaBlock: json({ ...doubaoBlock, providerId: 'relay' }),
      fallback: json({ model: relayOne, tried: [] }),
    },
  );
}

test('the upgrade moves every Doubao setting and open step back to what the user still has', () => {
  const dir = makeTestTempDir('remove-doubao-');
  onTestFinished(() => {
    releaseTestTempDir(dir);
  });
  const prior = migrationsBefore(dir, REMOVAL_TAG, 'prior');
  const path = join(dir, 'server.db');
  const source = new Database(path);
  source.function('cairn_step_write_generation', { deterministic: true }, () => 1);
  migrateDatabase(drizzle(source, { schema }), source, prior);
  seed(source);
  source.close();

  const sqlite = new Database(path);
  try {
    // The step tables are physically dropped by 0310_retire_step_tables, so the
    // historical Doubao-on-step assertions run before that migration.
    migrateDatabase(
      drizzle(sqlite, { schema }),
      sqlite,
      migrationsBefore(dir, RETIRE_STEP_TAG, 'pre-retire-step'),
    );
    const all = (query: string) => sqlite.prepare(query).all() as Row[];
    const parsed = (value: unknown) => (typeof value === 'string' ? JSON.parse(value) : value);
    expect(all('SELECT id FROM routing_rule ORDER BY id')).toEqual([
      { id: 'rule-clean' },
      { id: 'rule-mixed' },
      { id: 'rule-only-doubao' },
    ]);
    expect(
      all('SELECT id, modelOverrides FROM project ORDER BY id').map((row) => ({
        ...row,
        modelOverrides: parsed(row.modelOverrides),
      })),
    ).toEqual([
      {
        id: 'project-devin',
        modelOverrides: { coordinator: { provider: 'devin', modelId: 'm', thinkingLevel: null } },
      },
      { id: 'project-doubao', modelOverrides: null },
    ]);
    expect(
      all('SELECT teamId, models FROM team_top_models ORDER BY teamId').map((row) => ({
        ...row,
        models: parsed(row.models),
      })),
    ).toEqual([
      {
        teamId: 'team-a',
        models: [
          { provider: 'relay', modelId: 'two', thinkingLevel: null },
          { provider: 'relay', modelId: 'one', thinkingLevel: null },
        ],
      },
      { teamId: 'team-b', models: [] },
    ]);
    const steps = Object.fromEntries(
      all(
        `SELECT step.id, step.status, step.holdReason, step.holdUntil, step.holdCount, step.machineId,
           step.targetMachineId, step.routedFromMachineId, step.routedReason, step.mcpGrant,
           step_quota.quotaBlock, step_quota.fallback, step_quota.ranModel,
           step_subscription.claudeSubscriptionId
         FROM step
         LEFT JOIN step_quota ON step_quota.stepId = step.id
         LEFT JOIN step_subscription ON step_subscription.stepId = step.id`,
      ).map((row) => [row.id, row]),
    );
    const released = {
      status: 'pending',
      holdReason: null,
      holdUntil: null,
      holdCount: 0,
      machineId: null,
      targetMachineId: null,
      routedFromMachineId: null,
      routedReason: null,
      mcpGrant: null,
      quotaBlock: null,
      fallback: null,
      ranModel: null,
    };
    expect(steps['step-parked']).toMatchObject({ ...released, claudeSubscriptionId: null });
    expect(steps['step-held']).toMatchObject(released);
    expect(steps['step-fallback']).toMatchObject({
      status: 'pending',
      fallback: null,
      ranModel: JSON.stringify({ provider: 'relay', modelId: 'one' }),
    });
    expect(steps['step-finished']).toMatchObject({ status: 'done' });
    expect(parsed(steps['step-finished']?.quotaBlock)).toMatchObject({ providerId: 'doubao' });
    expect(parsed(steps['step-finished']?.fallback)).toMatchObject({
      model: { provider: 'doubao' },
    });
    expect(steps['step-other-quota']).toMatchObject({ status: 'waiting_quota', holdCount: 2 });
    expect(parsed(steps['step-other-quota']?.quotaBlock)).toMatchObject({ providerId: 'relay' });
    expect(all("SELECT name FROM sqlite_schema WHERE name = 'doubao_subscription'")).toEqual([]);
    expect(
      (sqlite.pragma('table_info(step)') as { name: string }[]).map(({ name }) => name),
    ).not.toContain('doubaoSubscriptionId');
    migrateDatabase(drizzle(sqlite, { schema }), sqlite);
    expect(sqlite.pragma('foreign_key_check')).toEqual([]);
  } finally {
    sqlite.close();
  }
});

test('the old Doubao subscription route is gone', async () => {
  const s = bootServer();
  onTestFinished(() => s.dispose());
  const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/doubao-subscriptions`);
  expect(res.status).toBe(404);
});

test('an old runner that still reports a Doubao block adds no Doubao model', async () => {
  const s = bootServer();
  onTestFinished(() => s.dispose());
  const apiKey = await issueApiKey(s);
  const enrolled = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify(readyMachine({ teamId: s.team.id, name: 'old-runner' })),
  });
  expect(enrolled.status).toBe(200);
  const { machineId, token } = (await enrolled.json()) as { machineId: string; token: string };
  const presence = await s.app.request('/api/machine/presence', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      capabilities: {
        mcpServers: [],
        skills: [],
        doubao: {
          installed: true,
          authenticated: true,
          platformSupported: true,
          models: [{ id: 'auto', name: 'Auto' }],
        },
      },
    }),
  });
  expect(presence.status).toBe(200);
  const stored = s.db
    .select({ capabilities: schema.machine.capabilities })
    .from(schema.machine)
    .where(eq(schema.machine.id, machineId))
    .get()?.capabilities;
  expect(stored).toBeDefined();
  expect(Object.keys(stored ?? {})).not.toContain('doubao');
  const sources = getModelSources({ db: s.db }, s.team.id).sources;
  expect(sources.map((source) => source.runtime)).not.toContain('doubao');
  expect(JSON.stringify(sources)).not.toContain('"auto"');
});
