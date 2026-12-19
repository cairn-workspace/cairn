import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { machineStreamEventSchema } from '@cairn/shared';
import Database from 'better-sqlite3';
import { expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { bootServer, createTestApiKey } from './helpers.js';
import { migrateAll, migrateUpTo } from './migrate-helpers.js';

const OWNER_TOKEN = 'cairn-owner-credential-removal';

test('the manual token rotation route and stream event no longer exist', async () => {
  const s = bootServer({ authToken: OWNER_TOKEN });
  const key = createTestApiKey(s, {
    teamId: s.team.id,
    name: 'removal',
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
  const enrolled = await s.app.request('/api/machine/enroll', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ teamId: s.team.id, name: 'removal-host' }),
  });
  expect(enrolled.status).toBe(200);
  const { machineId } = (await enrolled.json()) as { machineId: string };
  const rotate = await s.app.request(`/api/machines/${machineId}/rotate-token`, {
    method: 'POST',
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  expect(rotate.status).toBe(404);
  const list = await s.app.request('/api/machines', {
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
  });
  expect(JSON.stringify(await list.json())).not.toContain('tokenReauthRequired');
  expect(
    machineStreamEventSchema.safeParse({ type: 'token.rotate', rotationId: 'r1' }).success,
  ).toBe(false);
  const claim = await s.app.request('/api/machine/token-rotate/ack', {
    method: 'POST',
    headers: { authorization: `Bearer ${'0'.repeat(64)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ rotationId: 'r1' }),
  });
  expect(claim.status).toBe(401);
});

test('the migration drops the rotation columns and leftover schedules but keeps paired machines', () => {
  const directory = makeTestTempDir('cairn-rotation-removal-');
  const sqlite = new Database(join(directory, 'db.sqlite'));
  try {
    migrateUpTo(sqlite, directory, '0296_retire_cairn_browser');
    sqlite.pragma('foreign_keys = OFF');
    sqlite
      .prepare(
        "INSERT INTO machine (id, teamId, name, tokenHash, pendingTokenHash, tokenReauthRequired) VALUES ('m1', 't1', 'host', 'hash-1', 'pending-1', 1)",
      )
      .run();
    sqlite
      .prepare(
        "INSERT INTO due_event (id, kind, dueAt, attempts) VALUES ('token-rotate:m1', 'machine-token-rotate', 1, 0), ('sweep:main', 'sweep', 1, 0)",
      )
      .run();
    migrateAll(sqlite);
    const columns = sqlite.prepare("SELECT name FROM pragma_table_info('machine')").all() as {
      name: string;
    }[];
    const names = columns.map((column) => column.name);
    expect(names).not.toContain('pendingTokenHash');
    expect(names).not.toContain('tokenReauthRequired');
    expect(sqlite.prepare("SELECT tokenHash FROM machine WHERE id = 'm1'").get()).toEqual({
      tokenHash: 'hash-1',
    });
    expect(sqlite.prepare('SELECT id FROM due_event').all()).toEqual([{ id: 'sweep:main' }]);
  } finally {
    sqlite.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
