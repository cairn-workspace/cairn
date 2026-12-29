import { extractCompoundIdentifiers } from '@cairn/shared';
import type BetterSqlite3 from 'better-sqlite3';
import {
  extractQueryEntityTokens,
  extractSearchQueryTokens,
  searchCjkDualFts,
  stemEnglishWord,
  tokenizeSearchIndexTerms,
} from './cjk-fts5.js';

export interface MultiHopRawRow {
  docKey: string;
  teamId: string;
  projectId: string | null;
  scope: string;
  relPath: string;
  title: string;
  content: string;
  updatedAt: number;
  sha256: string;
  size: number;
  rank: number;
}

export interface MultiHopSeed {
  docKey: string;
  title: string;
  content: string;
  score: number;
}

export interface MultiHopBridgeMatch {
  row: MultiHopRawRow;
  hop: number;
  seedScore: number;
  bridgeWeight: number;
  bridgeCount: number;
  hasStrongBridge: boolean;
}

const MAX_HOPS = 2;
const MAX_SEEDS_PER_HOP = 2;
const MAX_BRIDGE_QUERY_TERMS = 24;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const LONG_ASCII_RE = /^[a-z0-9_-]{5,}$/;
const DATE_OR_PURE_NUM_RE = /^(?:\d+|\d{4}[_-]\d{2}.*)$/i;
const ISO_TIMESTAMP_RE =
  /\b\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?\b/gi;

const GENERIC_BRIDGE_WORDS = new Set([
  'project',
  'service',
  'system',
  'config',
  'default',
  'current',
  'currently',
  'active',
  'status',
  'update',
  'updated',
  'notes',
  'note',
  'entry',
  'team',
  'teams',
  'user',
  'users',
  'internal',
  'production',
  'staging',
  'environment',
  'server',
  'client',
  'through',
  'inside',
  'named',
  'using',
  'requires',
  'required',
  'within',
  'complete',
  'passes',
  'blocks',
  'ships',
  'powers',
  'routes',
  'stores',
  'writes',
  'must',
  'need',
  'needs',
  'least',
  'days',
  'minutes',
  'month',
  'months',
  'year',
  'years',
  'handle',
  '必须',
  '经过',
  '需要',
  '至少',
  '如果',
  '应该',
  '通过',
  '使用',
  '配置',
  '环境',
]);

interface BridgeToken {
  tok: string;
  stem: string;
  weight: number;
  strong: boolean;
}

function escapeFtsTerm(term: string): string {
  if (term === '') return '';
  return `"${term.replaceAll('"', '""')}"`;
}

function extractSeedBridgeTokens(
  seed: MultiHopSeed,
  excludedTokens: ReadonlySet<string>,
): BridgeToken[] {
  const text = `${seed.title}\n${seed.content}`.replace(ISO_TIMESTAMP_RE, ' ');
  const compounds = new Set(extractCompoundIdentifiers(text));
  const entities = extractQueryEntityTokens(text);
  const rawTokens = extractSearchQueryTokens(text);
  const byTok = new Map<string, BridgeToken>();

  for (const compound of compounds) {
    if (
      excludedTokens.has(compound) ||
      GENERIC_BRIDGE_WORDS.has(compound) ||
      DATE_OR_PURE_NUM_RE.test(compound)
    ) {
      continue;
    }
    byTok.set(compound, { tok: compound, stem: compound, weight: 3.2, strong: true });
  }

  for (const tok of rawTokens) {
    const stem = stemEnglishWord(tok);
    if (
      excludedTokens.has(tok) ||
      excludedTokens.has(stem) ||
      GENERIC_BRIDGE_WORDS.has(tok) ||
      GENERIC_BRIDGE_WORDS.has(stem) ||
      byTok.has(tok)
    ) {
      continue;
    }
    if (DATE_OR_PURE_NUM_RE.test(tok)) continue;
    const isEntity = entities.has(tok);
    const isCjk = CJK_CHAR_RE.test(tok);
    const weight = isEntity ? 1.8 : isCjk ? 1.2 : LONG_ASCII_RE.test(tok) ? 1.3 : 1.0;
    byTok.set(tok, { tok, stem, weight, strong: false });
  }

  return [...byTok.values()]
    .sort((a, b) => b.weight - a.weight || a.tok.localeCompare(b.tok))
    .slice(0, MAX_BRIDGE_QUERY_TERMS);
}

function queryBridgeRows(
  sqlite: BetterSqlite3.Database,
  teamId: string,
  scopeSql: string,
  scopeParams: readonly unknown[],
  bridgeTokens: readonly BridgeToken[],
): MultiHopRawRow[] {
  const matchTerms: string[] = [];
  const cjkTokens: string[] = [];
  for (const { tok, stem } of bridgeTokens) {
    const escaped = escapeFtsTerm(tok);
    if (escaped !== '') matchTerms.push(escaped);
    if (stem !== tok && stem.length >= 4) {
      const escapedStem = escapeFtsTerm(stem);
      if (escapedStem !== '') matchTerms.push(escapedStem);
    }
    if (CJK_CHAR_RE.test(tok)) cjkTokens.push(tok);
  }
  if (matchTerms.length === 0) return [];
  const match = [...new Set(matchTerms)].slice(0, 48).join(' OR ');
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
    .all(match, teamId, ...scopeParams) as MultiHopRawRow[];

  const byKey = new Map(rows.map((r) => [r.docKey, r]));
  if (cjkTokens.length > 0) {
    const dualHits = searchCjkDualFts(sqlite, cjkTokens.join(' '), 'memory_fts', teamId);
    const missing = dualHits.map((h) => h.docKey).filter((k) => !byKey.has(k));
    const rankByKey = new Map(dualHits.map((h) => [h.docKey, h.rank]));
    for (let start = 0; start < missing.length; start += 200) {
      const chunk = missing.slice(start, start + 200);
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
        .all(teamId, ...chunk, ...scopeParams) as MultiHopRawRow[];
      for (const extra of extraRows) {
        byKey.set(extra.docKey, { ...extra, rank: rankByKey.get(extra.docKey) ?? extra.rank });
      }
    }
  }
  return [...byKey.values()];
}

export function discoverMultiHopMatches(params: {
  sqlite: BetterSqlite3.Database;
  teamId: string;
  scopeSql: string;
  scopeParams: readonly unknown[];
  initialSeeds: readonly MultiHopSeed[];
  excludedTokens: ReadonlySet<string>;
  isAuthoritative: (content: string) => boolean;
}): Map<string, MultiHopBridgeMatch> {
  const { sqlite, teamId, scopeSql, scopeParams, initialSeeds, excludedTokens, isAuthoritative } =
    params;
  const discovered = new Map<string, MultiHopBridgeMatch>();
  const expandedSeeds = new Set<string>();
  let frontier: MultiHopSeed[] = initialSeeds.slice(0, MAX_SEEDS_PER_HOP);

  for (let hop = 1; hop <= MAX_HOPS && frontier.length > 0; hop += 1) {
    const nextFrontier: MultiHopSeed[] = [];
    for (const seed of frontier) {
      if (expandedSeeds.has(seed.docKey)) continue;
      expandedSeeds.add(seed.docKey);
      const bridgeTokens = extractSeedBridgeTokens(seed, excludedTokens);
      if (bridgeTokens.length === 0) continue;
      const rows = queryBridgeRows(sqlite, teamId, scopeSql, scopeParams, bridgeTokens);
      for (const row of rows) {
        if (row.docKey === seed.docKey || row.docKey === initialSeeds[0]?.docKey) continue;
        if (!isAuthoritative(row.content)) continue;
        const docTokens = new Set(tokenizeSearchIndexTerms(`${row.title}\n${row.content}`));
        let bridgeWeight = 0;
        let bridgeCount = 0;
        let hasStrongBridge = false;
        for (const bt of bridgeTokens) {
          if (docTokens.has(bt.tok) || docTokens.has(bt.stem)) {
            bridgeWeight += bt.weight;
            bridgeCount += 1;
            if (bt.strong) hasStrongBridge = true;
          }
        }
        const qualifies = hasStrongBridge || (bridgeCount >= 2 && bridgeWeight >= 2.4);
        if (!qualifies) continue;
        const prev = discovered.get(row.docKey);
        if (prev === undefined || bridgeWeight > prev.bridgeWeight) {
          discovered.set(row.docKey, {
            row,
            hop,
            seedScore: seed.score,
            bridgeWeight,
            bridgeCount,
            hasStrongBridge,
          });
        }
        if (hop < MAX_HOPS) {
          nextFrontier.push({
            docKey: row.docKey,
            title: row.title,
            content: row.content,
            score: seed.score + 0.08 * hop,
          });
        }
      }
    }
    nextFrontier.sort((a, b) => a.score - b.score || a.docKey.localeCompare(b.docKey));
    frontier = nextFrontier.slice(0, MAX_SEEDS_PER_HOP);
  }

  return discovered;
}
