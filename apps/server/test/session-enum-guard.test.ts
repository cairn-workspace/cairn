import {
  oarSessionKindSchema,
  oarSessionListResponseSchema,
  oarSessionStatusSchema,
} from '@cairn/shared';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { session } from '../src/db/schema.js';
import { migrateAll, migrateUpTo } from './migrate-helpers.js';

const BEFORE_GUARD = '0351_retire_team_devin_key';
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) releaseTestTempDir(dir);
});

function openMigrated(upTo?: string): { sqlite: Database.Database; dir: string } {
  const dir = makeTestTempDir('session-enum-guard');
  dirs.push(dir);
  const sqlite = new Database(':memory:');
  sqlite.pragma('foreign_keys = ON');
  if (upTo === undefined) migrateAll(sqlite);
  else migrateUpTo(sqlite, dir, upTo);
  sqlite.prepare("INSERT INTO team (id, name, createdAt) VALUES ('t1','t',1)").run();
  return { sqlite, dir };
}

const insertSession = (sqlite: Database.Database, id: string, kind: string, status: string) =>
  sqlite
    .prepare(
      `INSERT INTO session (id, teamId, kind, runtime, status, runEpoch, nextGlobalSeq, epochCursors, createdAt, updatedAt)
       VALUES (?, 't1', ?, 'antigravity', ?, 1, 1, '{}', 1, 1)`,
    )
    .run(id, kind, status);

describe('session.kind and session.status stay inside the shared enums', () => {
  test('every shared enum value is writable', () => {
    const { sqlite } = openMigrated();
    let n = 0;
    for (const kind of oarSessionKindSchema.options)
      for (const status of oarSessionStatusSchema.options)
        insertSession(sqlite, `s${n++}`, kind, status);
    expect(n).toBe(oarSessionKindSchema.options.length * oarSessionStatusSchema.options.length);
  });

  test('a value outside the enums cannot be inserted or updated', () => {
    const { sqlite } = openMigrated();
    expect(() => insertSession(sqlite, 'bad1', 'worker', 'queued')).toThrow();
    expect(() => insertSession(sqlite, 'bad2', 'task', 'active')).toThrow();
    insertSession(sqlite, 'ok', 'worker', 'active');
    expect(() =>
      sqlite.prepare("UPDATE session SET status = 'queued' WHERE id = 'ok'").run(),
    ).toThrow();
    expect(() =>
      sqlite.prepare("UPDATE session SET kind = 'task' WHERE id = 'ok'").run(),
    ).toThrow();
  });

  test('rows already stored outside the enums read back inside them after migrating', () => {
    const { sqlite } = openMigrated(BEFORE_GUARD);
    insertSession(sqlite, 'old-status', 'worker', 'queued');
    insertSession(sqlite, 'old-kind', 'task', 'disposed');
    insertSession(sqlite, 'fine', 'helper', 'warm_idle');
    migrateAll(sqlite);
    const rows = drizzle(sqlite).select().from(session).all();
    expect(() =>
      oarSessionListResponseSchema.parse({
        sessions: rows.map((r) => ({
          ...r,
          epochCursors: r.epochCursors ?? {},
          closedAt: null,
          ship: null,
        })),
      }),
    ).not.toThrow();
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId['old-status']?.status).toBe('interrupted');
    expect(byId['old-kind']?.kind).toBe('worker');
    expect(byId.fine?.kind).toBe('helper');
  });
});
