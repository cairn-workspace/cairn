import type BetterSqlite3 from 'better-sqlite3';
import { type Db, sqliteClientOf } from '../db/client.js';
import {
  buildBigramMatchQuery,
  clearCjkDualFts,
  deleteCjkDualFts,
  extractQueryEntityTokens,
  extractSearchQueryTokens,
  searchCjkDualFts,
  stemEnglishWord,
  tokenizeSearchIndexTerms,
  upsertCjkDualFts,
} from './cjk-fts5.js';
import {
  listAllMemoryFiles,
  type MemoryDiskFile,
  type MemoryScope,
  memoryDocKey,
} from './memory-file-layout.js';
import { discoverMultiHopMatches } from './memory-multihop.js';
import { isFullySupersededMemoryDoc, isNonAuthoritativeMemoryDoc } from './memory-stale-rules.js';
import {
  extractTemporalPeriodTokens,
  fetchTemporalNeighbors,
  isTemporalRelationQuery,
  matchesTemporalPeriod,
  TEMPORAL_PERIOD_BOOST_SCORE,
} from './memory-temporal.js';
import { expandCrossLingualQuery } from './memory-xling.js';

const DIGIT_TOKEN_RE = /\d/;
const LONG_ASCII_TOKEN_RE = /^[a-z0-9_-]{5,}$/;
const LEXICAL_SCALE = 1.4;
const COVERAGE_BOOST_WEIGHT = 1.1;
const TITLE_COVERAGE_BOOST_WEIGHT = 0.35;
const SUPERSEDED_DOC_PENALTY = 2.5;
const NON_AUTHORITATIVE_DOC_PENALTY = 1.4;
const BRIDGE_BOOST_WEIGHT = 1.6;
const PROJECT_BOOST_SCORE = 1.25;
const TEMPORAL_ANCHOR_BOOST_SCORE = 0.85;
// Keep strictly below PROJECT_BOOST_SCORE (1.25) so scoped project docs always outrank team docs.
const MAX_RECENCY_BOOST_SCORE = 1.0;

const RELATIVE_TEMPORAL_QUERY_RE =
  /(?:\b(?:before|after|prior\s+to|earlier(?:\s+than)?|later(?:\s+than)?|following|preceding|between|chronolog(?:y|ical)|timeline|sequence)\b|之前|之后|以前|以后|早于|晚于|先后|时间线)/i;

const CALENDAR_MONTH_TOKEN_RE =
  /^(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)$/;

const GENERIC_QUERY_WORDS = new Set([
  'current',
  'currently',
  'latest',
  'last',
  'first',
  'most',
  'recently',
  'now',
  'located',
  'owner',
  'city',
  'event',
  'happened',
  'many',
  'days',
  'much',
  'time',
  'date',
  'used',
  'uses',
  'exact',
  'only',
  'must',
  'run',
  'runs',
]);

function queryTokenWeight(token: string, entityTokens: ReadonlySet<string>): number {
  if (DIGIT_TOKEN_RE.test(token) || entityTokens.has(token)) return 3.0;
  if (GENERIC_QUERY_WORDS.has(token)) return 0.4;
  if (LONG_ASCII_TOKEN_RE.test(token)) return 1.5;
  return 1.0;
}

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
  return sqliteClientOf(db);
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
  return tokenizeSearchIndexTerms(text).join(' ');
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
  const docmapKeys = new Set(
    (sqlite.prepare('SELECT docKey FROM memory_fts_docmap').all() as { docKey: string }[]).map(
      (row) => row.docKey,
    ),
  );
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
      fts.terms !== memoryFtsTerms(`${file.title}\n${file.content}`) ||
      !docmapKeys.has(file.docKey);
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
  const orphanDual = sqlite
    .prepare(
      'SELECT d.docKey FROM memory_fts_docmap d LEFT JOIN memory_fts_meta m ON m.docKey = d.docKey WHERE m.docKey IS NULL',
    )
    .all() as { docKey: string }[];
  for (const row of orphanDual) {
    deleteCjkDualFts(sqlite, row.docKey);
    removed += 1;
  }
  return { scanned: files.length, synced, removed, rebuilt: false };
}

export function memoryFtsMatchQuery(query: string): string {
  return buildBigramMatchQuery(query);
}

function buildExpandedMatchQuery(baseMatch: string, extraTerms: readonly string[]): string {
  if (extraTerms.length === 0) return baseMatch;
  const parts = baseMatch === '' ? [] : [baseMatch];
  const seen = new Set<string>();
  for (const term of extraTerms) {
    if (term === '' || seen.has(term)) continue;
    seen.add(term);
    parts.push(`"${term.replaceAll('"', '""')}"`);
    if (parts.length >= 64) break;
  }
  return parts.join(' OR ');
}

function hasTokenOrEquiv(
  tokenSet: ReadonlySet<string>,
  tok: string,
  stem: string,
  equivalents: ReadonlySet<string> | undefined,
): boolean {
  if (tokenSet.has(tok) || tokenSet.has(stem)) return true;
  if (equivalents === undefined) return false;
  for (const eq of equivalents) {
    if (tokenSet.has(eq)) return true;
  }
  return false;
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
  const baseMatch = memoryFtsMatchQuery(input.query);
  const xling = expandCrossLingualQuery(input.query);
  const match = buildExpandedMatchQuery(baseMatch, xling.ftsTerms);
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
  const rows = sqlite
    .prepare(
      `SELECT f.docKey, f.teamId, f.projectId, f.scope, f.relPath, f.title, f.content,
              m.updatedAt, m.sha256, m.size, bm25(memory_fts, 0, 0, 0, 0, 0, 10, 1, 5) AS rank
       FROM memory_fts f JOIN memory_fts_meta m ON m.docKey = f.docKey
       WHERE memory_fts MATCH ? AND f.teamId = ? ${scopeSql}`,
    )
    .all(match, input.teamId, ...scopeParams) as Array<Omit<MemoryFtsHit, 'score' | 'superseded'>>;
  const byDocKey = new Map(rows.map((row) => [row.docKey, row]));
  const dualQuery =
    xling.ftsTerms.length > 0 ? `${input.query} ${xling.ftsTerms.join(' ')}` : input.query;
  const dualHits = searchCjkDualFts(sqlite, dualQuery, 'memory_fts', input.teamId);
  const dualRankByKey = new Map(dualHits.map((hit) => [hit.docKey, hit.rank]));
  const missingDualKeys = dualHits.map((h) => h.docKey).filter((k) => !byDocKey.has(k));
  for (let start = 0; start < missingDualKeys.length; start += 200) {
    const chunk = missingDualKeys.slice(start, start + 200);
    const placeholders = chunk.map(() => '?').join(', ');
    const extraRows = sqlite
      .prepare(
        `SELECT f.docKey, f.teamId, f.projectId, f.scope, f.relPath, f.title, f.content,
                m.updatedAt, m.sha256, m.size, 0 AS rank
         FROM memory_fts f JOIN memory_fts_meta m ON m.docKey = f.docKey
         WHERE f.teamId = ? AND f.docKey IN (${placeholders}) ${scopeSql}`,
      )
      .all(input.teamId, ...chunk, ...scopeParams) as Array<
      Omit<MemoryFtsHit, 'score' | 'superseded'>
    >;
    for (const extra of extraRows) {
      byDocKey.set(extra.docKey, { ...extra, rank: dualRankByKey.get(extra.docKey) ?? extra.rank });
    }
  }
  const candidates = [...byDocKey.values()];
  const queryTokens = extractSearchQueryTokens(input.query);
  const entityTokens = extractQueryEntityTokens(input.query);
  const isRelativeTemporalQuery = RELATIVE_TEMPORAL_QUERY_RE.test(input.query);
  const temporalMonthTokens = isRelativeTemporalQuery
    ? queryTokens.filter((tok) => CALENDAR_MONTH_TOKEN_RE.test(tok))
    : [];
  const queryTokenWeights = queryTokens.map((tok) => ({
    tok,
    stem: stemEnglishWord(tok),
    w: queryTokenWeight(tok, entityTokens),
    equivs: xling.equivalentsByToken.get(tok),
  }));
  const totalQueryWeight = queryTokenWeights.reduce((sum, entry) => sum + entry.w, 0);
  const temporalRelation = isTemporalRelationQuery(input.query);
  const temporalPeriodTokens = temporalRelation
    ? extractTemporalPeriodTokens(input.query)
    : new Set<string>();
  const maxUpdatedAt = candidates.reduce((max, row) => Math.max(max, row.updatedAt), 0);
  const maxAbsRank = candidates.reduce((max, row) => Math.max(max, Math.abs(row.rank)), 1);
  const preScoreCandidate = (row: Omit<MemoryFtsHit, 'score' | 'superseded'>) => {
    const projectBoost =
      typeof input.projectId === 'string' && row.projectId === input.projectId
        ? PROJECT_BOOST_SCORE
        : 0;
    const docTokens = new Set(tokenizeSearchIndexTerms(`${row.title}\n${row.content}`));
    const titleTokens = new Set(tokenizeSearchIndexTerms(row.title));
    let matchedWeight = 0;
    let matchedTitleWeight = 0;
    for (const { tok, stem, w, equivs } of queryTokenWeights) {
      if (hasTokenOrEquiv(docTokens, tok, stem, equivs)) matchedWeight += w;
      if (hasTokenOrEquiv(titleTokens, tok, stem, equivs)) matchedTitleWeight += w;
    }
    const coverage = totalQueryWeight > 0 ? matchedWeight / totalQueryWeight : 0;
    const titleCoverage = totalQueryWeight > 0 ? matchedTitleWeight / totalQueryWeight : 0;
    const normRank = (row.rank / maxAbsRank) * LEXICAL_SCALE;
    const coverageBoost = coverage * COVERAGE_BOOST_WEIGHT;
    const titleBoost = titleCoverage * TITLE_COVERAGE_BOOST_WEIGHT;
    const superseded = isFullySupersededMemoryDoc(row.content);
    const supersededPenalty = superseded ? SUPERSEDED_DOC_PENALTY : 0;
    const nonAuth = !superseded && isNonAuthoritativeMemoryDoc(row.content, input.query);
    const nonAuthPenalty = nonAuth ? NON_AUTHORITATIVE_DOC_PENALTY : 0;
    const temporalAnchorMatch =
      !superseded &&
      !nonAuth &&
      ((temporalMonthTokens.length > 0 && temporalMonthTokens.some((tok) => docTokens.has(tok))) ||
        (temporalRelation && matchesTemporalPeriod(docTokens, temporalPeriodTokens, row.content)));
    const temporalBoost = temporalAnchorMatch
      ? Math.max(TEMPORAL_ANCHOR_BOOST_SCORE, TEMPORAL_PERIOD_BOOST_SCORE)
      : 0;
    const baseScore =
      normRank -
      projectBoost -
      coverageBoost -
      titleBoost -
      temporalBoost +
      supersededPenalty +
      nonAuthPenalty;
    return { row, coverage, superseded, nonAuth, temporalAnchorMatch, baseScore };
  };

  const preScored = candidates.map(preScoreCandidate);
  let anchorUpdatedAt = maxUpdatedAt;
  if (temporalRelation && preScored.length > 0) {
    let bestAnchor = preScored[0];
    for (const item of preScored) {
      if (bestAnchor === undefined || item.baseScore < bestAnchor.baseScore) bestAnchor = item;
    }
    if (bestAnchor !== undefined) anchorUpdatedAt = bestAnchor.row.updatedAt;
  }

  const finalizeCandidate = ({
    row,
    coverage,
    superseded,
    nonAuth,
    temporalAnchorMatch,
    baseScore,
  }: ReturnType<typeof preScoreCandidate>) => {
    const ageDays = temporalRelation
      ? Math.abs(anchorUpdatedAt - row.updatedAt) / 86_400_000
      : Math.max(0, (maxUpdatedAt - row.updatedAt) / 86_400_000);
    const recencyBoost = (coverage > 0 ? MAX_RECENCY_BOOST_SCORE : 0.45) * Math.exp(-ageDays / 30);
    return {
      row: { ...row, superseded, score: baseScore - recencyBoost },
      coverage,
      superseded,
      nonAuth,
      bridgeLinked: false,
      temporalAnchorMatch,
    };
  };

  const scoreCandidate = (row: Omit<MemoryFtsHit, 'score' | 'superseded'>) =>
    finalizeCandidate(preScoreCandidate(row));

  const sortScored = (a: ReturnType<typeof scoreCandidate>, b: ReturnType<typeof scoreCandidate>) =>
    a.row.score - b.row.score ||
    b.row.updatedAt - a.row.updatedAt ||
    a.row.relPath.localeCompare(b.row.relPath);

  const scored = candidates.map(scoreCandidate).sort(sortScored);
  const initialSeeds = scored
    .filter((entry) => !entry.superseded && !entry.nonAuth && entry.coverage > 0)
    .slice(0, 2)
    .map((entry) => ({
      docKey: entry.row.docKey,
      title: entry.row.title,
      content: entry.row.content,
      score: entry.row.score,
    }));

  if (initialSeeds.length > 0) {
    const excludedTokens = new Set<string>();
    for (const tok of queryTokens) {
      excludedTokens.add(tok);
      excludedTokens.add(stemEnglishWord(tok));
    }
    for (const term of xling.ftsTerms) {
      excludedTokens.add(term);
      excludedTokens.add(stemEnglishWord(term));
    }
    const bridgeMatches = discoverMultiHopMatches({
      sqlite,
      teamId: input.teamId,
      scopeSql,
      scopeParams,
      initialSeeds,
      excludedTokens,
      isAuthoritative: (content) =>
        !isFullySupersededMemoryDoc(content) && !isNonAuthoritativeMemoryDoc(content, input.query),
    });
    if (bridgeMatches.size > 0) {
      const scoredByKey = new Map(scored.map((entry) => [entry.row.docKey, entry]));
      for (const [docKey, bm] of bridgeMatches) {
        const strength = Math.min(1, bm.bridgeWeight / 4.5);
        const bridgeBoost = strength * BRIDGE_BOOST_WEIGHT * (bm.hop === 1 ? 1.0 : 0.85);
        const minBridgeScore = bm.seedScore + 0.05 * bm.hop;
        const anchoredScore =
          bm.seedScore + 0.08 * bm.hop + (1 - Math.min(1, bm.bridgeWeight / 6)) * 0.2;
        const existing = scoredByKey.get(docKey);
        if (existing !== undefined) {
          if (!existing.superseded && !existing.nonAuth) {
            const boosted = Math.min(existing.row.score - bridgeBoost, anchoredScore);
            existing.row.score = Math.min(existing.row.score, Math.max(minBridgeScore, boosted));
            existing.bridgeLinked = true;
          }
        } else {
          const entry = scoreCandidate(bm.row);
          if (!entry.superseded && !entry.nonAuth) {
            const boosted = Math.min(entry.row.score - bridgeBoost, anchoredScore);
            entry.row.score = Math.max(minBridgeScore, boosted);
            entry.bridgeLinked = true;
            scored.push(entry);
            scoredByKey.set(docKey, entry);
          }
        }
      }
      scored.sort(sortScored);
    }
  }

  const first = scored[0];
  const shouldPruneTail =
    !temporalRelation &&
    scored.length > 1 &&
    queryTokens.length >= 2 &&
    first !== undefined &&
    !first.superseded &&
    !first.nonAuth &&
    first.coverage >= 0.4;
  const pruned = shouldPruneTail
    ? scored.filter(
        (entry) =>
          entry.bridgeLinked ||
          entry.coverage >= first.coverage * 0.5 ||
          (entry.superseded && entry.coverage >= 0.5) ||
          entry.temporalAnchorMatch ||
          entry.row.score <= first.row.score * 0.55,
      )
    : scored;
  const ranked: MemoryFtsHit[] = pruned.map((entry) => entry.row);
  if (temporalRelation && first !== undefined && !first.superseded && !first.nonAuth) {
    const neighbors = fetchTemporalNeighbors(sqlite, {
      teamId: input.teamId,
      query: input.query,
      anchorUpdatedAt: first.row.updatedAt,
      existingDocKeys: new Set(byDocKey.keys()),
      scopeSql,
      scopeParams,
    });
    if (neighbors.length > 0) {
      ranked.push(...neighbors);
      ranked.sort(
        (a, b) =>
          a.score - b.score || b.updatedAt - a.updatedAt || a.relPath.localeCompare(b.relPath),
      );
    }
  }
  const rawOffset = input.offset ?? 0;
  const rawLimit = input.limit ?? 20;
  const offset = Number.isFinite(rawOffset) ? Math.max(0, Math.trunc(rawOffset)) : 0;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20;
  return { hits: ranked.slice(offset, offset + limit), total: ranked.length };
}
