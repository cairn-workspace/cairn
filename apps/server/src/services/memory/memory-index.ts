import type BetterSqlite3 from 'better-sqlite3';
import type { Db } from '../../db/client.js';
import {
  buildBigramMatchQuery,
  clearCjkDualFts,
  deleteCjkDualFts,
  extractSearchQueryTokens,
  searchCjkDualFts,
  tokenizeCjkBigrams,
  upsertCjkDualFts,
} from './cjk-fts5.js';
import {
  listAllMemoryFiles,
  type MemoryDiskFile,
  type MemoryScope,
  memoryDocKey,
} from './memory-file-layout.js';
import { isStaleMemoryLine } from './memory-stale-rules.js';

export interface MemoryFtsReconcileResult {
  scanned: number;
  synced: number;
  removed: number;
  rebuilt: boolean;
}

export interface MemoryFtsHit {
  docKey: string;
  teamId: string;
  projectId: string | null;
  scope: string;
  relPath: string;
  title: string;
  content: string;
  rank: number;
  score: number;
  updatedAt: number;
  sha256: string;
  size: number;
  superseded: boolean;
}

function sqliteOf(db: Db): BetterSqlite3.Database {
  return (db as unknown as { $client: BetterSqlite3.Database }).$client;
}

function ftsTableState(sqlite: BetterSqlite3.Database): 'missing' | 'fts5' | 'wrong' {
  const row = sqlite
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'memory_fts'")
    .get() as { sql: string } | undefined;
  if (row === undefined) return 'missing';
  return row.sql.toLowerCase().includes('using fts5') ? 'fts5' : 'wrong';
}

function ensureMemoryFts(db: Db): void {
  const sqlite = sqliteOf(db);
  sqlite.exec(`CREATE TABLE IF NOT EXISTS memory_fts_meta (
    docKey text PRIMARY KEY NOT NULL,
    teamId text NOT NULL,
    projectId text,
    scope text NOT NULL,
    relPath text NOT NULL,
    sha256 text NOT NULL,
    mtimeMs integer NOT NULL,
    size integer NOT NULL,
    updatedAt integer NOT NULL
  )`);
  sqlite.exec(
    'CREATE INDEX IF NOT EXISTS memory_fts_meta_scope_idx ON memory_fts_meta (teamId, projectId, scope)',
  );
  sqlite.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS memory_fts_meta_path_idx ON memory_fts_meta (teamId, projectId, scope, relPath)',
  );
  const state = ftsTableState(sqlite);
  if (state === 'wrong') sqlite.exec('DROP TABLE memory_fts');
  if (state !== 'fts5') {
    sqlite.exec(`CREATE VIRTUAL TABLE memory_fts USING fts5(
      docKey UNINDEXED,
      teamId UNINDEXED,
      projectId UNINDEXED,
      scope UNINDEXED,
      relPath UNINDEXED,
      title,
      content,
      terms,
      tokenize='unicode61'
    )`);
  }
}

function memoryFtsTerms(text: string): string {
  return tokenizeCjkBigrams(text).join(' ');
}

export function syncMemoryFile(db: Db, file: MemoryDiskFile): void {
  ensureMemoryFts(db);
  const sqlite = sqliteOf(db);
  const terms = memoryFtsTerms(`${file.title}\n${file.content}`);
  const write = sqlite.transaction(() => {
    sqlite.prepare('DELETE FROM memory_fts WHERE docKey = ?').run(file.docKey);
    sqlite
      .prepare(
        `INSERT INTO memory_fts (docKey, teamId, projectId, scope, relPath, title, content, terms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        file.docKey,
        file.teamId,
        file.projectId,
        file.scope,
        file.relPath,
        file.title,
        file.content,
        terms,
      );
    sqlite
      .prepare(
        `INSERT INTO memory_fts_meta (docKey, teamId, projectId, scope, relPath, sha256, mtimeMs, size, updatedAt)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(docKey) DO UPDATE SET
           teamId = excluded.teamId,
           projectId = excluded.projectId,
           scope = excluded.scope,
           relPath = excluded.relPath,
           sha256 = excluded.sha256,
           mtimeMs = excluded.mtimeMs,
           size = excluded.size,
           updatedAt = excluded.updatedAt`,
      )
      .run(
        file.docKey,
        file.teamId,
        file.projectId,
        file.scope,
        file.relPath,
        file.sha256,
        Math.round(file.mtimeMs),
        file.size,
        file.updatedAt,
      );
    upsertCjkDualFts(sqlite, {
      docKey: file.docKey,
      title: file.title,
      content: file.content,
    });
  });
  write();
}

export function removeMemoryFileFromFts(db: Db, scope: MemoryScope, relPath: string): void {
  ensureMemoryFts(db);
  const key = memoryDocKey(scope, relPath);
  const sqlite = sqliteOf(db);
  const write = sqlite.transaction(() => {
    sqlite.prepare('DELETE FROM memory_fts WHERE docKey = ?').run(key);
    sqlite.prepare('DELETE FROM memory_fts_meta WHERE docKey = ?').run(key);
    deleteCjkDualFts(sqlite, key);
  });
  write();
}

interface MetaRow {
  docKey: string;
  teamId: string;
  projectId: string | null;
  scope: string;
  relPath: string;
  sha256: string;
  mtimeMs: number;
  size: number;
  updatedAt: number;
}

function metaRows(sqlite: BetterSqlite3.Database, teamId?: string): MetaRow[] {
  if (teamId !== undefined) {
    return sqlite
      .prepare('SELECT * FROM memory_fts_meta WHERE teamId = ?')
      .all(teamId) as MetaRow[];
  }
  return sqlite.prepare('SELECT * FROM memory_fts_meta').all() as MetaRow[];
}

export function rebuildMemoryIndex(
  db: Db,
  dataDir: string,
  teamId?: string,
): MemoryFtsReconcileResult {
  ensureMemoryFts(db);
  const sqlite = sqliteOf(db);
  const files = listAllMemoryFiles(dataDir, teamId);
  const write = sqlite.transaction(() => {
    if (teamId === undefined) {
      sqlite.prepare('DELETE FROM memory_fts').run();
      sqlite.prepare('DELETE FROM memory_fts_meta').run();
      clearCjkDualFts(sqlite);
    } else {
      const existingKeys = (
        sqlite.prepare('SELECT docKey FROM memory_fts_meta WHERE teamId = ?').all(teamId) as {
          docKey: string;
        }[]
      ).map((r) => r.docKey);
      sqlite.prepare('DELETE FROM memory_fts WHERE teamId = ?').run(teamId);
      sqlite.prepare('DELETE FROM memory_fts_meta WHERE teamId = ?').run(teamId);
      clearCjkDualFts(sqlite, existingKeys);
    }
    for (const file of files) {
      const terms = memoryFtsTerms(`${file.title}\n${file.content}`);
      sqlite
        .prepare(
          `INSERT INTO memory_fts (docKey, teamId, projectId, scope, relPath, title, content, terms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          file.docKey,
          file.teamId,
          file.projectId,
          file.scope,
          file.relPath,
          file.title,
          file.content,
          terms,
        );
      sqlite
        .prepare(
          `INSERT INTO memory_fts_meta (docKey, teamId, projectId, scope, relPath, sha256, mtimeMs, size, updatedAt)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          file.docKey,
          file.teamId,
          file.projectId,
          file.scope,
          file.relPath,
          file.sha256,
          Math.round(file.mtimeMs),
          file.size,
          file.updatedAt,
        );
      upsertCjkDualFts(sqlite, {
        docKey: file.docKey,
        title: file.title,
        content: file.content,
      });
    }
  });
  write();
  return { scanned: files.length, synced: files.length, removed: 0, rebuilt: true };
}

export function reconcileMemoryFts(
  db: Db,
  dataDir: string,
  options: { teamId?: string; rebuild?: boolean } = {},
): MemoryFtsReconcileResult {
  ensureMemoryFts(db);
  if (options.rebuild === true) return rebuildMemoryIndex(db, dataDir, options.teamId);
  const sqlite = sqliteOf(db);
  const files = listAllMemoryFiles(dataDir, options.teamId);
  const byKey = new Map(files.map((file) => [file.docKey, file]));
  const metas = metaRows(sqlite, options.teamId);
  const metasByKey = new Map(metas.map((row) => [row.docKey, row]));
  let synced = 0;
  let removed = 0;
  for (const file of files) {
    const meta = metasByKey.get(file.docKey);
    const fts = sqlite
      .prepare('SELECT content, terms FROM memory_fts WHERE docKey = ?')
      .get(file.docKey) as { content: string; terms: string } | undefined;
    const drifted =
      meta === undefined ||
      meta.sha256 !== file.sha256 ||
      meta.size !== file.size ||
      Math.round(file.mtimeMs) !== meta.mtimeMs ||
      fts === undefined ||
      fts.content !== file.content ||
      fts.terms !== memoryFtsTerms(`${file.title}\n${file.content}`);
    if (drifted) {
      syncMemoryFile(db, file);
      synced += 1;
    }
  }
  for (const meta of metas) {
    if (byKey.has(meta.docKey)) continue;
    sqlite.prepare('DELETE FROM memory_fts WHERE docKey = ?').run(meta.docKey);
    sqlite.prepare('DELETE FROM memory_fts_meta WHERE docKey = ?').run(meta.docKey);
    deleteCjkDualFts(sqlite, meta.docKey);
    removed += 1;
  }
  const orphanFts = (
    options.teamId === undefined
      ? (sqlite.prepare('SELECT docKey FROM memory_fts').all() as { docKey: string }[])
      : (sqlite.prepare('SELECT docKey FROM memory_fts WHERE teamId = ?').all(options.teamId) as {
          docKey: string;
        }[])
  ).filter((row) => !byKey.has(row.docKey));
  for (const row of orphanFts) {
    sqlite.prepare('DELETE FROM memory_fts WHERE docKey = ?').run(row.docKey);
    sqlite.prepare('DELETE FROM memory_fts_meta WHERE docKey = ?').run(row.docKey);
    deleteCjkDualFts(sqlite, row.docKey);
    removed += 1;
  }
  return { scanned: files.length, synced, removed, rebuilt: false };
}

function isSupersededMemoryContent(content: string): boolean {
  const bodyLines = content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  if (bodyLines.length === 0) return false;
  return bodyLines.every((line) => isStaleMemoryLine(line));
}

function queryTokenWeight(token: string): number {
  if (/\d/.test(token)) return 2.0;
  if (/^[a-z0-9_-]{4,}$/.test(token)) return 1.6;
  if (/^[a-z0-9_-]+$/.test(token)) return 1.2;
  return 0.5;
}

export function memoryFtsMatchQuery(query: string): string {
  return buildBigramMatchQuery(query);
}

export function searchMemoryFts(
  db: Db,
  input: {
    teamId: string;
    query: string;
    projectId?: string | null;
    includeJournal?: boolean;
    limit?: number;
    offset?: number;
  },
): { hits: MemoryFtsHit[]; total: number } {
  ensureMemoryFts(db);
  const match = memoryFtsMatchQuery(input.query);
  if (match === '') return { hits: [], total: 0 };
  const sqlite = sqliteOf(db);
  const scopeParams: unknown[] = [];
  let scopeSql = '';
  if (input.projectId === null) {
    scopeSql = 'AND f.projectId IS NULL';
  } else if (typeof input.projectId === 'string') {
    scopeSql = 'AND (f.projectId IS NULL OR f.projectId = ?)';
    scopeParams.push(input.projectId);
  }
  if (input.includeJournal !== true) scopeSql += " AND f.relPath NOT LIKE 'journal/%'";
  const params: unknown[] = [match, input.teamId, ...scopeParams];
  const rows = sqlite
    .prepare(
      `SELECT f.docKey, f.teamId, f.projectId, f.scope, f.relPath, f.title, f.content,
              m.updatedAt, m.sha256, m.size, bm25(memory_fts, 0, 0, 0, 0, 0, 10, 1, 5) AS rank
       FROM memory_fts f
       JOIN memory_fts_meta m ON m.docKey = f.docKey
       WHERE memory_fts MATCH ?
         AND f.teamId = ?
         ${scopeSql}`,
    )
    .all(...params) as Array<Omit<MemoryFtsHit, 'score' | 'superseded'>>;
  const byDocKey = new Map(rows.map((row) => [row.docKey, row]));
  const dualHits = searchCjkDualFts(sqlite, input.query, 'memory_fts', input.teamId);
  const dualRankByKey = new Map(dualHits.map((hit) => [hit.docKey, hit.rank]));
  const missingDualKeys = dualHits
    .map((hit) => hit.docKey)
    .filter((docKey) => !byDocKey.has(docKey));
  for (let start = 0; start < missingDualKeys.length; start += 200) {
    const chunk = missingDualKeys.slice(start, start + 200);
    const placeholders = chunk.map(() => '?').join(', ');
    const extraRows = sqlite
      .prepare(
        `SELECT f.docKey, f.teamId, f.projectId, f.scope, f.relPath, f.title, f.content,
                m.updatedAt, m.sha256, m.size, 0 AS rank
         FROM memory_fts f
         JOIN memory_fts_meta m ON m.docKey = f.docKey
         WHERE f.teamId = ?
           AND f.docKey IN (${placeholders})
           ${scopeSql}`,
      )
      .all(input.teamId, ...chunk, ...scopeParams) as Array<
      Omit<MemoryFtsHit, 'score' | 'superseded'>
    >;
    for (const extra of extraRows) {
      byDocKey.set(extra.docKey, {
        ...extra,
        rank: dualRankByKey.get(extra.docKey) ?? extra.rank,
      });
    }
  }
  const candidates = [...byDocKey.values()];
  const queryTokens = extractSearchQueryTokens(input.query);
  const totalQueryWeight = queryTokens.reduce((sum, token) => sum + queryTokenWeight(token), 0);
  const maxUpdatedAt = candidates.reduce((max, row) => Math.max(max, row.updatedAt), 0);
  const ranked = candidates
    .map((row) => {
      const docTokens = new Set(tokenizeCjkBigrams(`${row.title}\n${row.content}`));
      const matchedWeight = queryTokens.reduce(
        (sum, token) => sum + (docTokens.has(token) ? queryTokenWeight(token) : 0),
        0,
      );
      const coverageRatio = totalQueryWeight > 0 ? matchedWeight / totalQueryWeight : 0;
      const rankScale = Math.max(1, Math.abs(row.rank));
      const coverageBoost = 1.6 * coverageRatio;
      const projectBoost =
        typeof input.projectId === 'string' && row.projectId === input.projectId ? 1.25 : 0;
      const ageDays = Math.max(0, (maxUpdatedAt - row.updatedAt) / 86_400_000);
      const recencyBoost =
        Math.min(1.5, Math.max(0.5, rankScale * 0.35)) *
        Math.exp(-ageDays / 21) *
        Math.max(0.25, coverageRatio);
      const superseded = isSupersededMemoryContent(row.content);
      const supersededPenalty = superseded ? 3.0 : 0;
      return {
        ...row,
        superseded,
        score: row.rank - projectBoost - coverageBoost - recencyBoost + supersededPenalty,
      };
    })
    .sort(
      (a, b) =>
        a.score - b.score || b.updatedAt - a.updatedAt || a.relPath.localeCompare(b.relPath),
    );
  const rawOffset = input.offset ?? 0;
  const rawLimit = input.limit ?? 20;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20;
  return { hits: ranked.slice(offset, offset + limit), total: ranked.length };
}
