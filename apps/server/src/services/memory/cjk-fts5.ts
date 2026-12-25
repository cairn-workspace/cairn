import {
  buildBigramMatchQuery,
  buildTrigramMatchQuery,
  extractCompoundIdentifiers,
  extractQueryEntityTokens,
  extractSearchQueryTokens,
  stemEnglishWord,
  tokenizeCjkBigrams,
  tokenizeSearchIndexTerms,
} from '@cairn/shared';
import type BetterSqlite3 from 'better-sqlite3';

export {
  buildBigramMatchQuery,
  buildTrigramMatchQuery,
  extractCompoundIdentifiers,
  extractQueryEntityTokens,
  extractSearchQueryTokens,
  stemEnglishWord,
  tokenizeCjkBigrams,
  tokenizeSearchIndexTerms,
};

export interface CjkDualFtsTables {
  docmap: string;
  bigram: string;
  trigram: string;
}

/**
 * The dual SQLite FTS5 tables are created by the `0323_cjk_dual_fts` migration:
 * - `*_bigram`: `unicode61` with `content=''` and `contentless_delete=1`
 * - `*_trigram`: `trigram` with `detail='none'` and `columnsize=0`
 * - `*_docmap`: maps `docKey` <-> `ftsRowId` so contentless deletes work by rowid.
 */
export function dualFtsTableNames(prefix = 'memory_fts'): CjkDualFtsTables {
  return {
    docmap: `${prefix}_docmap`,
    bigram: `${prefix}_bigram`,
    trigram: `${prefix}_trigram`,
  };
}

export interface CjkDualFtsDocument {
  docKey: string;
  title: string;
  content: string;
}

export function upsertCjkDualFts(
  sqlite: BetterSqlite3.Database,
  doc: CjkDualFtsDocument,
  prefix = 'memory_fts',
): void {
  const tables = dualFtsTableNames(prefix);
  deleteCjkDualFts(sqlite, doc.docKey, prefix);
  const titleBigrams = tokenizeCjkBigrams(doc.title).join(' ');
  const contentBigrams = tokenizeCjkBigrams(doc.content).join(' ');
  const info = sqlite
    .prepare(`INSERT INTO ${tables.bigram} (title, content) VALUES (?, ?)`)
    .run(titleBigrams, contentBigrams);
  const rowid = Number(info.lastInsertRowid);
  sqlite
    .prepare(`INSERT INTO ${tables.trigram} (rowid, title, content) VALUES (?, ?, ?)`)
    .run(rowid, doc.title, doc.content);
  sqlite
    .prepare(`INSERT INTO ${tables.docmap} (docKey, ftsRowId) VALUES (?, ?)`)
    .run(doc.docKey, rowid);
}

export function deleteCjkDualFts(
  sqlite: BetterSqlite3.Database,
  docKey: string,
  prefix = 'memory_fts',
): void {
  const tables = dualFtsTableNames(prefix);
  const existing = sqlite
    .prepare(`SELECT ftsRowId FROM ${tables.docmap} WHERE docKey = ?`)
    .get(docKey) as { ftsRowId: number } | undefined;
  if (existing === undefined) return;
  sqlite.prepare(`DELETE FROM ${tables.bigram} WHERE rowid = ?`).run(existing.ftsRowId);
  sqlite.prepare(`DELETE FROM ${tables.trigram} WHERE rowid = ?`).run(existing.ftsRowId);
  sqlite.prepare(`DELETE FROM ${tables.docmap} WHERE docKey = ?`).run(docKey);
}

export function clearCjkDualFts(
  sqlite: BetterSqlite3.Database,
  docKeys?: readonly string[],
  prefix = 'memory_fts',
): void {
  const tables = dualFtsTableNames(prefix);
  if (docKeys === undefined) {
    sqlite.prepare(`DELETE FROM ${tables.bigram}`).run();
    sqlite.prepare(`DELETE FROM ${tables.trigram}`).run();
    sqlite.prepare(`DELETE FROM ${tables.docmap}`).run();
    return;
  }
  for (const docKey of docKeys) {
    deleteCjkDualFts(sqlite, docKey, prefix);
  }
}

export interface CjkDualFtsHit {
  docKey: string;
  rank: number;
  source: 'bigram' | 'trigram' | 'both';
}

export function searchCjkDualFts(
  sqlite: BetterSqlite3.Database,
  query: string,
  prefix = 'memory_fts',
  teamId?: string,
): CjkDualFtsHit[] {
  const tables = dualFtsTableNames(prefix);
  const byKey = new Map<string, CjkDualFtsHit>();
  const teamJoin =
    teamId === undefined ? '' : 'JOIN memory_fts_meta meta ON meta.docKey = d.docKey';
  const teamWhere = teamId === undefined ? '' : 'AND meta.teamId = ?';
  const searchParams = (match: string) => (teamId === undefined ? [match] : [match, teamId]);

  const bigramMatch = buildBigramMatchQuery(query);
  if (bigramMatch !== '') {
    const rows = sqlite
      .prepare(
        `SELECT d.docKey, bm25(${tables.bigram}, 10, 1) AS rank
         FROM ${tables.bigram}
         JOIN ${tables.docmap} d ON d.ftsRowId = ${tables.bigram}.rowid
         ${teamJoin}
         WHERE ${tables.bigram} MATCH ?
         ${teamWhere}`,
      )
      .all(...searchParams(bigramMatch)) as Array<{ docKey: string; rank: number }>;
    for (const row of rows) {
      byKey.set(row.docKey, { docKey: row.docKey, rank: row.rank, source: 'bigram' });
    }
  }

  const trigramMatch = buildTrigramMatchQuery(query);
  if (trigramMatch !== '') {
    const rows = sqlite
      .prepare(
        `SELECT d.docKey, bm25(${tables.trigram}, 10, 1) AS rank
         FROM ${tables.trigram}
         JOIN ${tables.docmap} d ON d.ftsRowId = ${tables.trigram}.rowid
         ${teamJoin}
         WHERE ${tables.trigram} MATCH ?
         ${teamWhere}`,
      )
      .all(...searchParams(trigramMatch)) as Array<{ docKey: string; rank: number }>;
    for (const row of rows) {
      const prev = byKey.get(row.docKey);
      if (prev === undefined) {
        byKey.set(row.docKey, { docKey: row.docKey, rank: row.rank, source: 'trigram' });
      } else {
        byKey.set(row.docKey, {
          docKey: row.docKey,
          rank: Math.min(prev.rank, row.rank) - 0.5,
          source: 'both',
        });
      }
    }
  }

  return [...byKey.values()].sort((a, b) => a.rank - b.rank || a.docKey.localeCompare(b.docKey));
}
