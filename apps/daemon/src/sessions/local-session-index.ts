import { type Dirent, existsSync, mkdirSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ownedByCairn } from '@cairn/oar-runtime/outside-usage';
import { buildBigramMatchQuery, tokenizeCjkBigrams } from '@cairn/shared';
import { type LocalSessionSource, parseLocalSessionFile } from './local-session-parsers.js';

export interface LocalSessionIndexOptions {
  readonly dbPath: string;
  readonly userHome: string;
  readonly enabled?: boolean;
  readonly cairnDirs?: readonly string[];
  readonly maxFilesPerScan?: number;
  readonly maxBytesPerFile?: number;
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

interface StoredMetaRow {
  file_path: string;
  mtime_ms: number;
  size: number;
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

const DEFAULT_MAX_FILES_PER_SCAN = 500;
const DEFAULT_MAX_BYTES_PER_FILE = 4 * 1024 * 1024;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 50;

function sourceRoots(
  userHome: string,
): Array<{ source: LocalSessionSource; dir: string; suffixes: readonly string[] }> {
  return [
    { source: 'claude', dir: join(userHome, '.claude', 'projects'), suffixes: ['.jsonl'] },
    { source: 'codex', dir: join(userHome, '.codex', 'sessions'), suffixes: ['.jsonl'] },
    { source: 'gemini', dir: join(userHome, '.gemini'), suffixes: ['.jsonl', '.json'] },
  ];
}

async function discoverCandidates(
  userHome: string,
  cairnDirs: readonly string[],
  maxFiles: number,
  maxBytes: number,
): Promise<{ candidates: CandidateFile[]; skipped: number; errors: number; seen: Set<string> }> {
  const candidates: CandidateFile[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let errors = 0;

  for (const root of sourceRoots(userHome)) {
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
      if (ownedByCairn(filePath, cairnDirs)) {
        skipped += 1;
        continue;
      }
      seen.add(filePath);
      if (candidates.length >= maxFiles) {
        skipped += 1;
        continue;
      }
      const info = await stat(filePath).catch(() => null);
      if (info === null || info.size === 0 || info.size > maxBytes) {
        skipped += 1;
        continue;
      }
      candidates.push({
        source: root.source,
        filePath,
        mtimeMs: Math.floor(info.mtimeMs),
        size: info.size,
      });
    }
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
  `);
}

export class LocalSessionIndex {
  private readonly dbPath: string;
  private readonly userHome: string;
  private readonly enabled: boolean;
  private readonly cairnDirs: readonly string[];
  private readonly maxFilesPerScan: number;
  private readonly maxBytesPerFile: number;
  private db: DatabaseSync | null = null;

  constructor(options: LocalSessionIndexOptions) {
    this.dbPath = options.dbPath;
    this.userHome = options.userHome;
    this.enabled = options.enabled ?? false;
    this.cairnDirs = options.cairnDirs ?? [];
    this.maxFilesPerScan = options.maxFilesPerScan ?? DEFAULT_MAX_FILES_PER_SCAN;
    this.maxBytesPerFile = options.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE;
  }

  private openDb(): DatabaseSync {
    if (this.db !== null) return this.db;
    if (this.dbPath !== ':memory:') {
      mkdirSync(dirname(this.dbPath), { recursive: true });
    }
    const db = new DatabaseSync(this.dbPath);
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
    const {
      candidates,
      skipped: discoveredSkipped,
      errors: discoveredErrors,
      seen,
    } = await discoverCandidates(
      this.userHome,
      this.cairnDirs,
      this.maxFilesPerScan,
      this.maxBytesPerFile,
    );

    const existingRows = db
      .prepare('SELECT file_path, mtime_ms, size FROM local_session_files')
      .all() as unknown as StoredMetaRow[];
    const existingByPath = new Map(existingRows.map((row) => [row.file_path, row]));

    const deleteMeta = db.prepare('DELETE FROM local_session_files WHERE file_path = ?');
    const deleteFts = db.prepare('DELETE FROM local_session_fts WHERE file_path = ?');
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

    let indexed = 0;
    let skipped = discoveredSkipped;
    let removed = 0;
    let errors = discoveredErrors;

    for (const row of existingRows) {
      if (!seen.has(row.file_path)) {
        deleteMeta.run(row.file_path);
        deleteFts.run(row.file_path);
        removed += 1;
      }
    }

    for (const candidate of candidates) {
      const prev = existingByPath.get(candidate.filePath);
      if (
        prev !== undefined &&
        prev.mtime_ms === candidate.mtimeMs &&
        prev.size === candidate.size
      ) {
        skipped += 1;
        continue;
      }
      let raw: string;
      try {
        raw = await readFile(candidate.filePath, 'utf8');
      } catch {
        errors += 1;
        continue;
      }
      const parsed = parseLocalSessionFile(
        candidate.source,
        raw,
        candidate.filePath,
        candidate.mtimeMs,
      );
      if (parsed === null) {
        deleteMeta.run(candidate.filePath);
        deleteFts.run(candidate.filePath);
        skipped += 1;
        continue;
      }
      if (parsed.projectCwd !== '' && ownedByCairn(parsed.projectCwd, this.cairnDirs)) {
        deleteMeta.run(candidate.filePath);
        deleteFts.run(candidate.filePath);
        skipped += 1;
        continue;
      }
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
    }

    return { scanned: candidates.length, indexed, skipped, removed, errors };
  }

  search(query: string, options: LocalSessionSearchOptions = {}): LocalSessionMatch[] {
    if (!this.enabled) return [];
    const matchQuery = buildBigramMatchQuery(query);
    if (matchQuery === '') return [];
    const db = this.openDb();
    const limit = Math.min(Math.max(options.limit ?? DEFAULT_LIMIT, 1), MAX_LIMIT);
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
      .all(...params) as unknown as SearchRow[];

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
