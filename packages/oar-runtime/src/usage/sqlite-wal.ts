import { copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Open a live SQLite store that may keep recent commits in its -wal file. When a
 * non-empty WAL exists, copy db + wal into a private temp dir and let SQLite
 * rebuild -shm there, so read-only stores are never opened for write and
 * uncheckpointed rows are never missed. Deletes the copy on completion.
 */
function runReadOnly(path: string, read: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(path, { readOnly: true, readBigInts: true });
  try {
    read(db);
  } finally {
    db.close();
  }
}

export function withWalDatabase(path: string, read: (db: DatabaseSync) => void): void {
  const walPath = `${path}-wal`;
  let walSize = 0;
  try {
    walSize = existsSync(walPath) ? statSync(walPath).size : 0;
  } catch {
    walSize = 0;
  }
  if (walSize === 0) {
    runReadOnly(path, read);
    return;
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'cairn-wal-copy-'));
  const tmpDb = join(tmpDir, basename(path));
  try {
    copyFileSync(path, tmpDb);
    copyFileSync(walPath, `${tmpDb}-wal`);
    runReadOnly(tmpDb, read);
  } finally {
    try {
      rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Best-effort cleanup after handles closed: a transient Windows lock must not fail a finished read.
    }
  }
}
