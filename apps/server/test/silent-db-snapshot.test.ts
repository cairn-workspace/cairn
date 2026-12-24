import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createSilentDbSnapshot,
  DEFAULT_SILENT_SNAPSHOT_KEEP,
  hasPendingMigrations,
} from '../src/db/silent-snapshot.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-db-snap-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('silent pre-upgrade/migration SQLite snapshots (#6571)', () => {
  it('writes verified snapshots, keeps only 3 most recent (new-before-old), and preserves good snapshots on failure', () => {
    expect(DEFAULT_SILENT_SNAPSHOT_KEEP).toBe(3);
    const dir = makeTempDir();
    const dbPath = join(dir, 'server.db');
    const backupDir = join(dir, 'backups', 'snapshots');

    const sqlite = new Database(dbPath);
    sqlite.pragma('journal_mode = WAL');
    sqlite.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);');
    sqlite.exec("INSERT INTO items (val) VALUES ('hello');");

    for (let i = 0; i < 5; i += 1) {
      sqlite.prepare('INSERT INTO items (val) VALUES (?)').run(`v${i}`);
      const res = createSilentDbSnapshot({
        dbPath,
        sqlite,
        reason: i % 2 === 0 ? 'migration' : 'upgrade',
        backupDir,
        nowMs: 1_700_000_000_000 + i * 1000,
      });
      expect(res.ok).toBe(true);
    }

    const files = readdirSync(backupDir)
      .filter((f) => f.endsWith('.sqlite'))
      .sort();
    expect(files).toHaveLength(3);
    expect(files.map((f) => f.split('-')[2])).toEqual([
      '1700000002000',
      '1700000003000',
      '1700000004000',
    ]);

    // Verify newest snapshot passes PRAGMA integrity_check and has the latest row
    const newestFile = files[2];
    if (!newestFile) throw new Error('Expected newest snapshot');
    const newest = new Database(join(backupDir, newestFile), { readonly: true });
    expect(newest.pragma('integrity_check', { simple: true })).toBe('ok');
    const count = newest.prepare('SELECT COUNT(*) as c FROM items').get() as { c: number };
    expect(count.c).toBe(6);
    newest.close();

    // If a subsequent snapshot fails (e.g., closed db), existing 3 good snapshots MUST remain intact
    sqlite.close();
    const failed = createSilentDbSnapshot({
      dbPath,
      sqlite,
      reason: 'channel-switch',
      backupDir,
      nowMs: 1_700_000_099_000,
    });
    expect(failed.ok).toBe(false);
    expect(readdirSync(backupDir).filter((f) => f.endsWith('.sqlite'))).toHaveLength(3);
  });

  it('detects pending migrations only when existing user tables are present', () => {
    const dir = makeTempDir();
    const migDir = join(dir, 'drizzle');
    const metaDir = join(migDir, 'meta');
    const sqlite = new Database(join(dir, 'test.db'));
    rmSync(migDir, { recursive: true, force: true });
    mkdirSync(metaDir, { recursive: true });
    writeFileSync(
      join(metaDir, '_journal.json'),
      JSON.stringify({
        entries: [
          { idx: 0, when: 1000, tag: '0000_init' },
          { idx: 1, when: 2000, tag: '0001_next' },
        ],
      }),
    );

    // Brand-new empty DB -> no snapshot needed
    expect(hasPendingMigrations(sqlite, migDir)).toBe(false);

    // Existing DB with 1 applied migration out of 2 -> pending!
    sqlite.exec(
      'CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at NUMERIC);',
    );
    sqlite.exec('CREATE TABLE users (id TEXT PRIMARY KEY);');
    sqlite.exec("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('h0', 1000);");
    expect(hasPendingMigrations(sqlite, migDir)).toBe(true);

    // All migrations applied -> not pending
    sqlite.exec("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('h1', 2000);");
    expect(hasPendingMigrations(sqlite, migDir)).toBe(false);
    sqlite.close();
  });
});
