import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { withWalDatabase } from '../src/usage/sqlite-wal.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-sqlite-wal-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('withWalDatabase', () => {
  it('reads a plain database directly in read-only mode with BigInt integers', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'plain.sqlite');
    const writer = new DatabaseSync(dbPath);
    writer.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
    writer.exec("INSERT INTO items (id, label) VALUES (1, 'alpha');");
    writer.close();

    let rows: Array<{ id: unknown; label: unknown }> = [];
    let writeFailed = false;
    withWalDatabase(dbPath, (db) => {
      rows = db.prepare('SELECT id, label FROM items').all() as Array<{
        id: unknown;
        label: unknown;
      }>;
      try {
        db.exec("INSERT INTO items (id, label) VALUES (2, 'beta');");
      } catch {
        writeFailed = true;
      }
    });

    expect(rows).toEqual([{ id: 1n, label: 'alpha' }]);
    expect(writeFailed).toBe(true);
  });

  it('opens directly without copying when the -wal file is empty', () => {
    const dir = makeTempDir();
    const dbPath = join(dir, 'empty-wal.sqlite');
    const writer = new DatabaseSync(dbPath);
    writer.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT);');
    writer.exec("INSERT INTO items (id, label) VALUES (7, 'zero-wal');");
    writer.close();
    writeFileSync(`${dbPath}-wal`, '');

    const beforeCopies = new Set(
      readdirSync(tmpdir()).filter((name) => name.startsWith('cairn-wal-copy-')),
    );
    let label: unknown;
    withWalDatabase(dbPath, (db) => {
      const row = db.prepare('SELECT label FROM items WHERE id = 7').get() as
        | { label: unknown }
        | undefined;
      label = row?.label;
    });
    const afterCopies = readdirSync(tmpdir()).filter(
      (name) => name.startsWith('cairn-wal-copy-') && !beforeCopies.has(name),
    );

    expect(label).toBe('zero-wal');
    expect(afterCopies).toEqual([]);
  });

  it('copies db and -wal to read uncheckpointed WAL commits without -shm and cleans up on error', () => {
    const dir = makeTempDir();
    const livePath = join(dir, 'live.sqlite');
    const roDir = join(dir, 'ro-store');
    mkdirSync(roDir);
    const snapshotPath = join(roDir, 'live.sqlite');
    const writer = new DatabaseSync(livePath);
    try {
      writer.exec('PRAGMA journal_mode = WAL;');
      writer.exec('PRAGMA wal_autocheckpoint = 0;');
      writer.exec('CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);');
      writer.exec("INSERT INTO notes (id, body) VALUES (1, 'committed-in-wal');");
      copyFileSync(livePath, snapshotPath);
      copyFileSync(`${livePath}-wal`, `${snapshotPath}-wal`);
    } finally {
      writer.close();
    }

    chmodSync(roDir, 0o555);
    try {
      const beforeCopies = new Set(
        readdirSync(tmpdir()).filter((name) => name.startsWith('cairn-wal-copy-')),
      );

      let seen: Array<{ id: unknown; body: unknown }> = [];
      withWalDatabase(snapshotPath, (db) => {
        seen = db.prepare('SELECT id, body FROM notes').all() as Array<{
          id: unknown;
          body: unknown;
        }>;
      });
      expect(seen).toEqual([{ id: 1n, body: 'committed-in-wal' }]);

      expect(() =>
        withWalDatabase(snapshotPath, () => {
          throw new Error('read-boom');
        }),
      ).toThrow('read-boom');

      const leakedCopies = readdirSync(tmpdir()).filter(
        (name) => name.startsWith('cairn-wal-copy-') && !beforeCopies.has(name),
      );
      expect(leakedCopies).toEqual([]);
    } finally {
      chmodSync(roDir, 0o755);
    }
  });
});
