import { createReadStream, type Dirent, existsSync, mkdirSync } from 'node:fs';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createZstdDecompress } from 'node:zlib';
import { localSessionSourceRoots } from '@cairn/oar-runtime';
import { ownedByCairn } from '@cairn/oar-runtime/outside-usage';
import { buildBigramMatchQuery, tokenizeCjkBigrams } from '@cairn/shared';
import { type LocalSessionSource, parseLocalSessionFile } from './local-session-parsers.js';
import { type StoredSessionMeta, scanSqliteLocalSessions } from './local-session-sqlite.js';

export interface LocalSessionIndexOptions {
  readonly dbPath: string;
  readonly userHome: string;
  readonly enabled?: boolean;
  readonly cairnDirs?: readonly string[];
  readonly maxFilesPerScan?: number;
  readonly maxBytesPerFile?: number;
  readonly maxFileUpdatesPerScan?: number;
  readonly maxAntigravityDbsPerScan?: number;
  readonly prioritizeDirtyCandidates?: boolean;
}

export interface LocalSessionScanStats {
  readonly scanned: number;
  readonly indexed: number;
  readonly skipped: number;
  readonly removed: number;
  readonly errors: number;
}

export interface LocalSessionSearchOptions {
  readonly source?: LocalSessionSource;
  readonly cwd?: string;
  readonly limit?: number;
}

export interface LocalSessionMatch {
  readonly source: LocalSessionSource;
  readonly sessionId: string;
  readonly title: string;
  readonly projectCwd: string;
  readonly updatedAt: number;
  readonly summaryExcerpt: string;
  readonly filePath: string;
  readonly score: number;
}

interface CandidateFile {
  readonly source: LocalSessionSource;
  readonly filePath: string;
  readonly mtimeMs: number;
  readonly size: number;
}

interface SearchRow {
  source: LocalSessionSource;
  session_id: string;
  title: string;
  project_cwd: string;
  updated_at: number;
  summary_excerpt: string;
  file_path: string;
  score: number;
}

function isLocalSessionSource(v: unknown): v is LocalSessionSource {
  return (
    v === 'claude' || v === 'codex' || v === 'gemini' || v === 'opencode' || v === 'antigravity'
  );
}
export function parseStoredSessionMeta(row: unknown): StoredSessionMeta | null {
  if (typeof row !== 'object' || row === null) return null;
  const r = row as Record<string, unknown>;
  if (
    typeof r.file_path !== 'string' ||
    typeof r.mtime_ms !== 'number' ||
    typeof r.size !== 'number'
  )
    return null;
  return { file_path: r.file_path, mtime_ms: r.mtime_ms, size: r.size };
}
export function parseSearchRow(row: unknown): SearchRow | null {
  if (typeof row !== 'object' || row === null) return null;
  const r = row as Record<string, unknown>;
  if (
    !isLocalSessionSource(r.source) ||
    typeof r.session_id !== 'string' ||
    typeof r.title !== 'string' ||
    typeof r.project_cwd !== 'string' ||
    typeof r.updated_at !== 'number' ||
    typeof r.summary_excerpt !== 'string' ||
    typeof r.file_path !== 'string' ||
    typeof r.score !== 'number'
  )
    return null;
  return {
    source: r.source,
    session_id: r.session_id,
    title: r.title,
    project_cwd: r.project_cwd,
    updated_at: r.updated_at,
    summary_excerpt: r.summary_excerpt,
    file_path: r.file_path,
    score: r.score,
  };
}
const DEFAULT_MAX_FILES_PER_SCAN = 2000;
const DEFAULT_MAX_BYTES_PER_FILE = 4 * 1024 * 1024;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

async function readZstdBounded(filePath: string, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const src = createReadStream(filePath);
    const zstd = createZstdDecompress();
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString('utf8'));
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    src.on('error', fail);
    zstd.on('error', (err) => {
      if (settled) return;
      fail(err);
    });
    zstd.on('data', (chunk: Buffer) => {
      if (settled) return;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        finish();
        src.destroy();
        zstd.destroy();
        return;
      }
      if (chunk.length <= remaining) {
        chunks.push(chunk);
        total += chunk.length;
      } else {
        chunks.push(chunk.subarray(0, remaining));
        total += remaining;
        finish();
        src.destroy();
        zstd.destroy();
      }
    });
    zstd.on('end', finish);
    src.pipe(zstd);
  });
}

async function readHeadAndTail(filePath: string, size: number, maxBytes: number): Promise<string> {
  const headLen = Math.max(1, Math.floor(maxBytes / 2));
  const tailLen = Math.max(1, maxBytes - headLen);
  const handle = await open(filePath, 'r');
  try {
    const headBuf = Buffer.allocUnsafe(headLen);
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const headRead = await handle.read(headBuf, 0, headLen, 0);
    const tailOffset = Math.max(headRead.bytesRead, size - tailLen);
    const actualTail = Math.min(tailLen, size - tailOffset);
    const tailRead =
      actualTail > 0 ? await handle.read(tailBuf, 0, actualTail, tailOffset) : { bytesRead: 0 };
    const headText = headBuf.subarray(0, headRead.bytesRead).toString('utf8');
    const tailText = tailBuf.subarray(0, tailRead.bytesRead).toString('utf8');
    return `${headText}\n${tailText}`;
  } finally {
    await handle.close();
  }
}

async function readSessionFileText(
  filePath: string,
  size: number,
  maxBytes: number,
): Promise<string> {
  if (filePath.toLowerCase().endsWith('.zst')) {
    return readZstdBounded(filePath, maxBytes);
  }
  if (size > maxBytes) {
    return readHeadAndTail(filePath, size, maxBytes);
  }
  return readFile(filePath, 'utf8');
}

async function discoverCandidates(
  userHome: string,
  cairnDirs: readonly string[],
  maxFiles: number,
  isDirty?: (filePath: string, mtimeMs: number, size: number) => boolean,
): Promise<{ candidates: CandidateFile[]; skipped: number; errors: number; seen: Set<string> }> {
  const discovered: CandidateFile[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let errors = 0;

  for (const root of localSessionSourceRoots(userHome)) {
    if (!existsSync(root.dir)) continue;
    let entries: Dirent[];
    try {
      entries = await readdir(root.dir, { recursive: true, withFileTypes: true });
    } catch {
      errors += 1;
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (!root.suffixes.some((suffix) => entry.name.toLowerCase().endsWith(suffix))) continue;
      const filePath = join(entry.parentPath, entry.name);
      if (root.requiredDirSegment !== undefined) {
        const relSegments = relative(root.dir, entry.parentPath).split(/[\\/]/);
        if (!relSegments.includes(root.requiredDirSegment)) continue;
      }
      if (ownedByCairn(filePath, cairnDirs)) {
        skipped += 1;
        continue;
      }
      seen.add(filePath);
      const info = await stat(filePath).catch(() => null);
      if (info === null || info.size === 0) {
        skipped += 1;
        continue;
      }
      discovered.push({
        source: root.source,
        filePath,
        mtimeMs: Math.floor(info.mtimeMs),
        size: info.size,
      });
    }
  }

  if (isDirty !== undefined) {
    const isDirtyFn = isDirty;
    discovered.sort((a, b) => {
      const da = isDirtyFn(a.filePath, a.mtimeMs, a.size) ? 1 : 0;
      const db = isDirtyFn(b.filePath, b.mtimeMs, b.size) ? 1 : 0;
      return db - da || b.mtimeMs - a.mtimeMs;
    });
  } else {
    discovered.sort((a, b) => b.mtimeMs - a.mtimeMs);
  }
  const candidates = discovered.slice(0, maxFiles);
  if (discovered.length > maxFiles) {
    skipped += discovered.length - maxFiles;
  }

  return { candidates, skipped, errors, seen };
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_session_files (
      file_path TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      session_id TEXT NOT NULL,
      title TEXT NOT NULL,
      project_cwd TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      summary_excerpt TEXT NOT NULL,
      mtime_ms INTEGER NOT NULL,
      size INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS local_session_fts USING fts5(
      file_path UNINDEXED,
      source UNINDEXED,
      project_cwd,
      title,
      content,
      tokenize='unicode61'
    );
    CREATE TABLE IF NOT EXISTS local_session_db_seen (
      db_path TEXT PRIMARY KEY,
      mtime_ms INTEGER NOT NULL,
      size INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_session_entry_hash (
      file_path TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS local_session_ignored (
      file_path TEXT PRIMARY KEY,
      mtime_ms INTEGER NOT NULL,
      size INTEGER NOT NULL
    );
  `);
}

export class LocalSessionIndex {
  private readonly dbPath: string;
  private readonly userHome: string;
  private readonly enabled: boolean;
  private readonly cairnDirs: readonly string[];
  private readonly maxFilesPerScan: number;
  private readonly maxBytesPerFile: number;
  private readonly maxFileUpdatesPerScan: number;
  private readonly maxAntigravityDbsPerScan: number;
  private readonly prioritizeDirtyCandidates: boolean;
  private backlogRemaining = false;
  private db: DatabaseSync | null = null;

  constructor(options: LocalSessionIndexOptions) {
    this.dbPath = options.dbPath;
    this.userHome = options.userHome;
    this.enabled = options.enabled ?? false;
    this.cairnDirs = options.cairnDirs ?? [];
    this.maxFilesPerScan = options.maxFilesPerScan ?? DEFAULT_MAX_FILES_PER_SCAN;
    this.maxBytesPerFile = options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
    this.maxFileUpdatesPerScan = options.maxFileUpdatesPerScan ?? Number.POSITIVE_INFINITY;
    this.maxAntigravityDbsPerScan = options.maxAntigravityDbsPerScan ?? Number.POSITIVE_INFINITY;
    this.prioritizeDirtyCandidates = options.prioritizeDirtyCandidates ?? false;
  }

  pendingBacklog(): boolean {
    return this.backlogRemaining;
  }

  private openDb(): DatabaseSync {
    if (this.db !== null) return this.db;
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
    if (this.dbPath !== ':memory:') {
      db.exec('PRAGMA busy_timeout = 3000;');
      db.exec('PRAGMA journal_mode = WAL;');
    }
    initSchema(db);
    this.db = db;
    return db;
  }

  close(): void {
    if (this.db !== null) {
      this.db.close();
      this.db = null;
    }
  }

  async scan(): Promise<LocalSessionScanStats> {
    if (!this.enabled) {
      return { scanned: 0, indexed: 0, skipped: 0, removed: 0, errors: 0 };
    }
    const db = this.openDb();
    const existingRows = db
      .prepare('SELECT file_path, mtime_ms, size FROM local_session_files')
      .all()
      .map(parseStoredSessionMeta)
      .filter((row): row is StoredSessionMeta => row !== null);
    const existingByPath = new Map(existingRows.map((row) => [row.file_path, row]));
    const ignoredRows = db
      .prepare('SELECT file_path, mtime_ms, size FROM local_session_ignored')
      .all()
      .map(parseStoredSessionMeta)
      .filter((row): row is StoredSessionMeta => row !== null);
    const ignoredByPath = new Map(ignoredRows.map((row) => [row.file_path, row]));
    const isDirtyFile = (filePath: string, mtimeMs: number, size: number): boolean => {
      const prev = existingByPath.get(filePath);
      if (prev !== undefined && prev.mtime_ms === mtimeMs && prev.size === size) return false;
      const ignored = ignoredByPath.get(filePath);
      if (ignored !== undefined && ignored.mtime_ms === mtimeMs && ignored.size === size) {
        return false;
      }
      return true;
    };

    const {
      candidates,
      skipped: discoveredSkipped,
      errors: discoveredErrors,
      seen,
    } = await discoverCandidates(
      this.userHome,
      this.cairnDirs,
      this.maxFilesPerScan,
      this.prioritizeDirtyCandidates ? isDirtyFile : undefined,
    );

    const hashRows = db
      .prepare('SELECT file_path, content_hash FROM local_session_entry_hash')
      .all() as Array<{ file_path?: unknown; content_hash?: unknown }>;
    const entryHashByPath = new Map<string, string>();
    for (const r of hashRows) {
      entryHashByPath.set(String(r.file_path), String(r.content_hash));
    }

    const dbSigRows = db
      .prepare('SELECT db_path, mtime_ms, size FROM local_session_db_seen')
      .all() as Array<{ db_path?: unknown; mtime_ms?: unknown; size?: unknown }>;
    const dbSignatures = new Map<string, { mtime_ms: number; size: number }>();
    for (const r of dbSigRows) {
      dbSignatures.set(String(r.db_path), {
        mtime_ms: Number(r.mtime_ms),
        size: Number(r.size),
      });
    }
    const sqliteResult = scanSqliteLocalSessions(this.userHome, this.cairnDirs, existingByPath, {
      maxAntigravityDbs: this.maxAntigravityDbsPerScan,
      maxEntries: this.maxFileUpdatesPerScan,
      entryHashes: entryHashByPath,
      dbSignatures,
    });
    if (sqliteResult.examinedAntigravityDbs.length > 0) {
      const upsertSeenDb = db.prepare(`
        INSERT INTO local_session_db_seen (db_path, mtime_ms, size) VALUES (?, ?, ?)
        ON CONFLICT(db_path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size = excluded.size
      `);
      for (const item of sqliteResult.examinedAntigravityDbs) {
        upsertSeenDb.run(item.dbPath, item.mtimeMs, item.size);
      }
    }
    for (const virtualPath of sqliteResult.seenPaths) {
      seen.add(virtualPath);
    }

    const deleteMeta = db.prepare('DELETE FROM local_session_files WHERE file_path = ?');
    const deleteFts = db.prepare('DELETE FROM local_session_fts WHERE file_path = ?');
    const deleteHash = db.prepare('DELETE FROM local_session_entry_hash WHERE file_path = ?');
    const upsertMeta = db.prepare(`
      INSERT INTO local_session_files (
        file_path, source, session_id, title, project_cwd, updated_at, summary_excerpt, mtime_ms, size
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET
        source = excluded.source,
        session_id = excluded.session_id,
        title = excluded.title,
        project_cwd = excluded.project_cwd,
        updated_at = excluded.updated_at,
        summary_excerpt = excluded.summary_excerpt,
        mtime_ms = excluded.mtime_ms,
        size = excluded.size
    `);
    const insertFts = db.prepare(
      'INSERT INTO local_session_fts (file_path, source, project_cwd, title, content) VALUES (?, ?, ?, ?, ?)',
    );
    const upsertHash = db.prepare(`
      INSERT INTO local_session_entry_hash (file_path, content_hash) VALUES (?, ?)
      ON CONFLICT(file_path) DO UPDATE SET content_hash = excluded.content_hash
    `);
    const upsertIgnored = db.prepare(`
      INSERT INTO local_session_ignored (file_path, mtime_ms, size) VALUES (?, ?, ?)
      ON CONFLICT(file_path) DO UPDATE SET mtime_ms = excluded.mtime_ms, size = excluded.size
    `);
    const deleteIgnored = db.prepare('DELETE FROM local_session_ignored WHERE file_path = ?');

    let indexed = 0;
    let skipped = discoveredSkipped + sqliteResult.skipped;
    let removed = 0;
    let errors = discoveredErrors + sqliteResult.errors;

    for (const row of existingRows) {
      if (!seen.has(row.file_path)) {
        deleteMeta.run(row.file_path);
        deleteFts.run(row.file_path);
        deleteHash.run(row.file_path);
        removed += 1;
      }
    }
    for (const row of ignoredRows) {
      if (!seen.has(row.file_path)) deleteIgnored.run(row.file_path);
    }

    const dirtyCandidates = candidates.filter((c) => isDirtyFile(c.filePath, c.mtimeMs, c.size));
    skipped += candidates.length - dirtyCandidates.length;
    const fileBudget = Number.isFinite(this.maxFileUpdatesPerScan)
      ? Math.max(0, this.maxFileUpdatesPerScan - sqliteResult.entries.length)
      : Number.POSITIVE_INFINITY;
    const toProcess = dirtyCandidates.slice(0, fileBudget);
    let fileUpdates = 0;
    for (const candidate of toProcess) {
      let raw: string;
      try {
        raw = await readSessionFileText(candidate.filePath, candidate.size, this.maxBytesPerFile);
      } catch {
        errors += 1;
        fileUpdates += 1;
        continue;
      }
      const parsed = parseLocalSessionFile(
        candidate.source,
        raw,
        candidate.filePath,
        candidate.mtimeMs,
      );
      if (
        parsed === null ||
        (parsed.projectCwd !== '' && ownedByCairn(parsed.projectCwd, this.cairnDirs))
      ) {
        deleteMeta.run(candidate.filePath);
        deleteFts.run(candidate.filePath);
        deleteHash.run(candidate.filePath);
        upsertIgnored.run(candidate.filePath, candidate.mtimeMs, candidate.size);
        skipped += 1;
        fileUpdates += 1;
        continue;
      }
      deleteIgnored.run(candidate.filePath);
      upsertMeta.run(
        candidate.filePath,
        parsed.source,
        parsed.sessionId,
        parsed.title,
        parsed.projectCwd,
        parsed.updatedAt,
        parsed.summaryExcerpt,
        candidate.mtimeMs,
        candidate.size,
      );
      deleteFts.run(candidate.filePath);
      insertFts.run(
        candidate.filePath,
        parsed.source,
        tokenizeCjkBigrams(parsed.projectCwd).join(' '),
        tokenizeCjkBigrams(parsed.title).join(' '),
        tokenizeCjkBigrams(parsed.searchableText).join(' '),
      );
      indexed += 1;
      fileUpdates += 1;
      if (this.maxFileUpdatesPerScan !== Number.POSITIVE_INFINITY && fileUpdates >= 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }

    let sqliteWrites = 0;
    for (const entry of sqliteResult.entries) {
      upsertMeta.run(
        entry.virtualPath,
        entry.parsed.source,
        entry.parsed.sessionId,
        entry.parsed.title,
        entry.parsed.projectCwd,
        entry.parsed.updatedAt,
        entry.parsed.summaryExcerpt,
        entry.mtimeMs,
        entry.size,
      );
      deleteFts.run(entry.virtualPath);
      insertFts.run(
        entry.virtualPath,
        entry.parsed.source,
        tokenizeCjkBigrams(entry.parsed.projectCwd).join(' '),
        tokenizeCjkBigrams(entry.parsed.title).join(' '),
        tokenizeCjkBigrams(entry.parsed.searchableText).join(' '),
      );
      indexed += 1;
      sqliteWrites += 1;
      if (this.maxFileUpdatesPerScan !== Number.POSITIVE_INFINITY && sqliteWrites >= 1) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    for (const [virtualPath, hash] of sqliteResult.entryHashes) {
      upsertHash.run(virtualPath, hash);
    }

    this.backlogRemaining =
      sqliteResult.deferredEntries > 0 ||
      sqliteResult.deferredAntigravityDbs > 0 ||
      dirtyCandidates.length > fileBudget;
    return {
      scanned: candidates.length + sqliteResult.entries.length,
      indexed,
      skipped,
      removed,
      errors,
    };
  }

  search(query: string, options: LocalSessionSearchOptions = {}): LocalSessionMatch[] {
    if (!this.enabled) return [];
    const matchQuery = buildBigramMatchQuery(query);
    if (matchQuery === '') return [];
    const db = this.openDb();
    const rawLimit = options.limit;
    const normalizedLimit =
      typeof rawLimit === 'number' && Number.isFinite(rawLimit)
        ? Math.trunc(rawLimit)
        : DEFAULT_LIMIT;
    const limit = Math.min(Math.max(normalizedLimit, 1), MAX_LIMIT);
    const clauses = ['local_session_fts MATCH ?'];
    const params: Array<string | number> = [matchQuery];
    if (options.source !== undefined) {
      clauses.push('m.source = ?');
      params.push(options.source);
    }
    if (options.cwd !== undefined && options.cwd.trim() !== '') {
      clauses.push('m.project_cwd LIKE ?');
      params.push(`%${options.cwd.trim()}%`);
    }
    params.push(limit);

    const rows = db
      .prepare(
        `SELECT m.source, m.session_id, m.title, m.project_cwd, m.updated_at, m.summary_excerpt, m.file_path,
                bm25(local_session_fts, 0.0, 0.0, 1.5, 4.0, 1.0) AS score
         FROM local_session_fts
         JOIN local_session_files m ON m.file_path = local_session_fts.file_path
         WHERE ${clauses.join(' AND ')}
         ORDER BY score ASC, m.updated_at DESC
         LIMIT ?`,
      )
      .all(...params)
      .map(parseSearchRow)
      .filter((row): row is SearchRow => row !== null);

    return rows.map((row) => ({
      source: row.source,
      sessionId: row.session_id,
      title: row.title,
      projectCwd: row.project_cwd,
      updatedAt: row.updated_at,
      summaryExcerpt: row.summary_excerpt,
      filePath: row.file_path,
      score: row.score,
    }));
  }
}
