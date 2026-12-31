import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, openSync, readSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const OUTSIDE_USAGE_CACHE_VERSION = 3;
export const OUTSIDE_USAGE_RETENTION_DAYS = 30;
export const OUTSIDE_USAGE_RETENTION_MS = OUTSIDE_USAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

export interface UsageCounts {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface OutsideUsageFileState {
  readonly tool: string;
  readonly path: string;
  readonly ino: number;
  readonly size: number;
  readonly mtime: number;
  readonly offset: number;
  readonly guardHash: string;
  readonly mode: string;
  readonly lastTotal: number;
}

export interface OutsideUsageRecord extends UsageCounts {
  readonly tool: string;
  readonly dedupeKey: string;
  readonly file: string;
  readonly at: number;
  readonly model: string;
  readonly folder: string;
  readonly provider: string;
  readonly sessionId?: string;
  readonly costUsd?: number;
  readonly thinking?: number;
  readonly cacheWrite5m?: number;
  readonly cacheWrite1h?: number;
  readonly speed?: string;
  readonly serviceTier?: string;
}

const SCHEMA = `
CREATE TABLE file_state (
  tool TEXT NOT NULL,
  path TEXT NOT NULL,
  ino INTEGER NOT NULL,
  size INTEGER NOT NULL,
  mtime REAL NOT NULL,
  offset INTEGER NOT NULL,
  guard_hash TEXT NOT NULL,
  mode TEXT NOT NULL,
  last_total INTEGER NOT NULL,
  PRIMARY KEY (tool, path)
) WITHOUT ROWID;
CREATE TABLE usage_records (
  tool TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  file TEXT NOT NULL,
  at INTEGER NOT NULL,
  model TEXT NOT NULL,
  folder TEXT NOT NULL,
  provider TEXT NOT NULL,
  session_id TEXT NOT NULL DEFAULT '',
  input INTEGER NOT NULL,
  output INTEGER NOT NULL,
  cache_read INTEGER NOT NULL,
  cache_write INTEGER NOT NULL,
  cost_usd REAL NOT NULL DEFAULT 0,
  thinking INTEGER NOT NULL DEFAULT 0,
  cache_write_5m INTEGER NOT NULL DEFAULT 0,
  cache_write_1h INTEGER NOT NULL DEFAULT 0,
  speed TEXT NOT NULL DEFAULT '',
  service_tier TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (tool, dedupe_key)
);
CREATE INDEX usage_records_at ON usage_records (at);
CREATE INDEX usage_records_tool_at ON usage_records (tool, at);
CREATE INDEX usage_records_tool_file ON usage_records (tool, file);
`;

const recordTotal = (row: UsageCounts): number =>
  row.input + row.output + row.cacheRead + row.cacheWrite;

/**
 * Daemon-private SQLite store for parsed outside-usage records and the files
 * they came from. Records are the source of truth; daily sums are aggregated
 * from them on every scan so a fuller snapshot or a corrected file always
 * replaces what was counted before.
 */
type Statement = ReturnType<DatabaseSync['prepare']>;

export class OutsideUsageCache {
  private readonly db: DatabaseSync;
  private readonly isFileBacked: boolean;
  private readonly stateStmt: Statement;
  private readonly saveStateStmt: Statement;
  private readonly deleteFileStmt: Statement;
  private readonly deleteCountsStmt: Statement;
  private readonly pruneRecordsStmt: Statement;
  private readonly putRecordStmt: Statement;
  private readonly rowsStmt: Statement;

  constructor(path: string) {
    this.isFileBacked = path !== ':memory:';
    if (this.isFileBacked) mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path, { readBigInts: true });
    this.db.exec('PRAGMA busy_timeout = 5000');
    const row = this.db.prepare('PRAGMA user_version').get() as
      | { user_version?: number | bigint }
      | undefined;
    const isCurrentVersion = Number(row?.user_version) === OUTSIDE_USAGE_CACHE_VERSION;
    if (this.isFileBacked) {
      const avRow = this.db.prepare('PRAGMA auto_vacuum').get() as
        | { auto_vacuum?: number | bigint }
        | undefined;
      if (Number(avRow?.auto_vacuum) !== 2) {
        this.db.exec('PRAGMA auto_vacuum = INCREMENTAL');
        if (isCurrentVersion) {
          this.db.exec('VACUUM');
        }
      }
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL');
    }
    if (!isCurrentVersion) {
      this.db.exec(
        `DROP TABLE IF EXISTS file_state; DROP TABLE IF EXISTS usage_records; ${SCHEMA} PRAGMA user_version = ${OUTSIDE_USAGE_CACHE_VERSION};`,
      );
    }
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS usage_records_at ON usage_records (at); CREATE INDEX IF NOT EXISTS usage_records_tool_file ON usage_records (tool, file)',
    );
    this.stateStmt = this.db.prepare(
      'SELECT tool, path, ino, size, mtime, offset, guard_hash AS guardHash, mode, last_total AS lastTotal FROM file_state WHERE tool = ? AND path = ?',
    );
    this.saveStateStmt = this.db.prepare(
      `INSERT INTO file_state (tool, path, ino, size, mtime, offset, guard_hash, mode, last_total)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tool, path) DO UPDATE SET
         ino = excluded.ino, size = excluded.size, mtime = excluded.mtime,
         offset = excluded.offset, guard_hash = excluded.guard_hash,
         mode = excluded.mode, last_total = excluded.last_total`,
    );
    this.deleteFileStmt = this.db.prepare('DELETE FROM usage_records WHERE tool = ? AND file = ?');
    this.deleteCountsStmt = this.db.prepare(
      "DELETE FROM usage_records WHERE tool = ? AND file = ? AND dedupe_key LIKE 'count:%'",
    );
    this.pruneRecordsStmt = this.db.prepare('DELETE FROM usage_records WHERE at < ?');
    this.putRecordStmt = this.db.prepare(
      `INSERT INTO usage_records (
         tool, dedupe_key, file, at, model, folder, provider, session_id,
         input, output, cache_read, cache_write,
         cost_usd, thinking, cache_write_5m, cache_write_1h, speed, service_tier
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tool, dedupe_key) DO UPDATE SET
         file = excluded.file, at = excluded.at, model = excluded.model,
         folder = excluded.folder, provider = excluded.provider, session_id = excluded.session_id,
         input = excluded.input, output = excluded.output,
         cache_read = excluded.cache_read, cache_write = excluded.cache_write,
         cost_usd = excluded.cost_usd, thinking = excluded.thinking,
         cache_write_5m = excluded.cache_write_5m, cache_write_1h = excluded.cache_write_1h,
         speed = excluded.speed, service_tier = excluded.service_tier
       WHERE (excluded.input + excluded.output + excluded.cache_read + excluded.cache_write)
               > (usage_records.input + usage_records.output + usage_records.cache_read + usage_records.cache_write)
          OR ((excluded.input + excluded.output + excluded.cache_read + excluded.cache_write)
               = (usage_records.input + usage_records.output + usage_records.cache_read + usage_records.cache_write)
              AND (excluded.cost_usd > usage_records.cost_usd
                OR (excluded.cost_usd = usage_records.cost_usd AND excluded.at > usage_records.at)))`,
    );
    this.rowsStmt = this.db.prepare(
      `SELECT tool, dedupe_key AS dedupeKey, file, at, model, folder, provider, session_id AS sessionId,
         input, output, cache_read AS cacheRead, cache_write AS cacheWrite,
         cost_usd AS costUsd, thinking, cache_write_5m AS cacheWrite5m,
         cache_write_1h AS cacheWrite1h, speed, service_tier AS serviceTier
       FROM usage_records WHERE at >= ? ORDER BY rowid`,
    );
  }

  close(): void {
    this.db.close();
  }

  begin(): void {
    this.db.exec('BEGIN IMMEDIATE');
  }

  commit(): void {
    this.db.exec('COMMIT');
  }

  rollback(): void {
    this.db.exec('ROLLBACK');
  }

  fileState(tool: string, path: string): OutsideUsageFileState | null {
    const row: Record<string, unknown> | undefined = this.stateStmt.get(tool, path);
    if (row === undefined) return null;
    return {
      tool: String(row.tool ?? ''),
      path: String(row.path ?? ''),
      ino: Number(row.ino ?? 0),
      size: Number(row.size ?? 0),
      mtime: Number(row.mtime ?? 0),
      offset: Number(row.offset ?? 0),
      guardHash: String(row.guardHash ?? ''),
      mode: String(row.mode ?? ''),
      lastTotal: Number(row.lastTotal ?? 0),
    };
  }

  saveFileState(state: OutsideUsageFileState): void {
    this.saveStateStmt.run(
      state.tool,
      state.path,
      state.ino,
      state.size,
      state.mtime,
      state.offset,
      state.guardHash,
      state.mode,
      state.lastTotal,
    );
  }

  deleteFileRecords(tool: string, file: string): void {
    this.deleteFileStmt.run(tool, file);
  }

  deleteFileCountRecords(tool: string, file: string): void {
    this.deleteCountsStmt.run(tool, file);
  }

  pruneOlderThan(cutoffMs: number, maxPages = 200): number {
    if (!Number.isFinite(cutoffMs)) return 0;
    const result = this.pruneRecordsStmt.run(cutoffMs);
    const changes = Number(result.changes ?? 0);
    if (changes > 0 && this.isFileBacked && maxPages > 0) {
      this.db.exec(`PRAGMA incremental_vacuum(${Math.floor(maxPages)})`);
    }
    return changes;
  }

  putRecord(record: OutsideUsageRecord): void {
    if (
      (recordTotal(record) === 0 && !(record.costUsd && record.costUsd > 0)) ||
      record.dedupeKey === ''
    )
      return;
    this.putRecordStmt.run(
      record.tool,
      record.dedupeKey,
      record.file,
      record.at,
      record.model,
      record.folder,
      record.provider,
      record.sessionId ?? '',
      record.input,
      record.output,
      record.cacheRead,
      record.cacheWrite,
      record.costUsd ?? 0,
      record.thinking ?? 0,
      record.cacheWrite5m ?? 0,
      record.cacheWrite1h ?? 0,
      record.speed ?? '',
      record.serviceTier ?? '',
    );
  }

  *iterateRowsSince(since: number): Generator<OutsideUsageRecord> {
    for (const raw of this.rowsStmt.iterate(since)) {
      const row = raw as Record<string, unknown>;
      yield {
        tool: String(row.tool ?? ''),
        dedupeKey: String(row.dedupeKey ?? ''),
        file: String(row.file ?? ''),
        at: Number(row.at ?? 0),
        model: String(row.model ?? ''),
        folder: String(row.folder ?? ''),
        provider: String(row.provider ?? ''),
        sessionId: String(row.sessionId ?? ''),
        input: Number(row.input ?? 0),
        output: Number(row.output ?? 0),
        cacheRead: Number(row.cacheRead ?? 0),
        cacheWrite: Number(row.cacheWrite ?? 0),
        costUsd: Number(row.costUsd ?? 0),
        thinking: Number(row.thinking ?? 0),
        cacheWrite5m: Number(row.cacheWrite5m ?? 0),
        cacheWrite1h: Number(row.cacheWrite1h ?? 0),
        speed: String(row.speed ?? ''),
        serviceTier: String(row.serviceTier ?? ''),
      };
    }
  }

  rowsSince(since: number): OutsideUsageRecord[] {
    return Array.from(this.iterateRowsSince(since));
  }
}

/** SHA-256 of the last 64 bytes before `offset`, used to notice a rewritten log. */
export function fileGuardHash(path: string, offset: number): string {
  if (offset <= 0) return '';
  const length = Math.min(64, offset);
  const buffer = Buffer.alloc(length);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buffer, 0, length, offset - length);
  } finally {
    closeSync(fd);
  }
  return createHash('sha256').update(buffer).digest('hex');
}
