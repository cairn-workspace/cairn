import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import Database from 'better-sqlite3';

export const DEFAULT_SILENT_SNAPSHOT_KEEP = 3;

export type SilentSnapshotReason = 'migration' | 'upgrade' | 'channel-switch';

export interface SilentSnapshotOptions {
  readonly dbPath: string;
  readonly sqlite: Database.Database;
  readonly reason: SilentSnapshotReason;
  readonly keep?: number;
  readonly backupDir?: string;
  readonly nowMs?: number;
}

export type SilentSnapshotResult =
  | { readonly ok: true; readonly path: string; readonly pruned: string[] }
  | { readonly ok: false; readonly error: string };

const SNAPSHOT_FILE_RE = /^server-db-(\d+)-[a-z-]+\.sqlite$/;

function parseSnapshotTimestamp(fileName: string): number {
  const m = SNAPSHOT_FILE_RE.exec(fileName);
  return m?.[1] ? Number(m[1]) : 0;
}

export function hasPendingMigrations(sqlite: Database.Database, migrationsFolder: string): boolean {
  const journalPath = join(migrationsFolder, 'meta', '_journal.json');
  if (!existsSync(journalPath)) return false;

  const userTableRow = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != '__drizzle_migrations' LIMIT 1",
    )
    .get() as { name: string } | undefined;
  if (!userTableRow) return false;

  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries?: Array<{ when?: number }>;
  };
  const entries = journal.entries ?? [];
  if (entries.length === 0) return false;
  const latestWhen = entries[entries.length - 1]?.when;
  if (typeof latestWhen !== 'number') return false;

  const migTable = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = '__drizzle_migrations' LIMIT 1",
    )
    .get() as { name: string } | undefined;
  if (!migTable) return true;

  const latestApplied = sqlite
    .prepare('SELECT MAX(created_at) AS maxCreatedAt FROM __drizzle_migrations')
    .get() as { maxCreatedAt: number | null } | undefined;
  const applied = latestApplied?.maxCreatedAt ?? -1;
  return applied < latestWhen;
}

function pruneOldSnapshots(backupDir: string, keep: number): string[] {
  const boundedKeep = Math.max(1, keep);
  const files = readdirSync(backupDir)
    .filter((f) => SNAPSHOT_FILE_RE.test(f))
    .sort((a, b) => {
      const diff = parseSnapshotTimestamp(a) - parseSnapshotTimestamp(b);
      return diff !== 0 ? diff : a.localeCompare(b);
    });
  if (files.length <= boundedKeep) return [];
  const toDelete = files.slice(0, files.length - boundedKeep);
  const pruned: string[] = [];
  for (const name of toDelete) {
    try {
      rmSync(join(backupDir, name), { force: true });
      pruned.push(name);
    } catch (err) {
      console.warn('[silent-snapshot] failed to prune old snapshot', name, err);
    }
  }
  return pruned;
}

export function createSilentDbSnapshot(opts: SilentSnapshotOptions): SilentSnapshotResult {
  const keep = opts.keep ?? DEFAULT_SILENT_SNAPSHOT_KEEP;
  const backupDir = opts.backupDir ?? join(dirname(opts.dbPath), 'backups', 'snapshots');
  const ts = opts.nowMs ?? Date.now();
  const finalName = `server-db-${ts}-${opts.reason}.sqlite`;
  const finalPath = join(backupDir, finalName);
  const tmpPath = join(
    backupDir,
    `.${finalName}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`,
  );

  try {
    mkdirSync(backupDir, { recursive: true });
    const escapedTmp = tmpPath.replace(/'/g, "''");
    opts.sqlite.exec(`VACUUM INTO '${escapedTmp}'`);

    const verifier = new Database(tmpPath, { readonly: true });
    let integrity: unknown;
    try {
      integrity = verifier.pragma('integrity_check', { simple: true });
    } finally {
      verifier.close();
    }
    if (integrity !== 'ok') {
      throw new Error(`Snapshot integrity_check failed: ${String(integrity)}`);
    }

    renameSync(tmpPath, finalPath);
    const pruned = pruneOldSnapshots(backupDir, keep);
    return { ok: true, path: finalPath, pruned };
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch (cleanupErr) {
      console.warn('[silent-snapshot] failed to remove temp snapshot', tmpPath, cleanupErr);
    }
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
