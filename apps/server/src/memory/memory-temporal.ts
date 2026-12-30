import type BetterSqlite3 from 'better-sqlite3';
import { isFullySupersededMemoryDoc, isNonAuthoritativeMemoryDoc } from './memory-stale-rules.js';

export const TEMPORAL_NEIGHBOR_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;
export const TEMPORAL_PERIOD_BOOST_SCORE = 0.9;
export const TEMPORAL_NEIGHBOR_BASE_SCORE = -0.35;

const TEMPORAL_RELATION_EN_RE =
  /\b(before|after|prior|preceding|following|earlier|later|between|since|until|preceded|followed)\b/i;
const TEMPORAL_RELATION_CJK_RE = /(之前|以前|之后|以后|早于|晚于|先后|期间)/;

const MONTH_TOKEN_RE =
  /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/;

const YEAR_TOKEN_RE = /\b(19\d{2}|20\d{2})\b/g;
const CJK_MONTH_RE = /(?<!\d)(?:0([1-9])|(1[0-2]|[1-9]))月/g;
const ASCII_WORD_RE = /[a-z]+/gi;

export function isTemporalRelationQuery(query: string): boolean {
  return TEMPORAL_RELATION_EN_RE.test(query) || TEMPORAL_RELATION_CJK_RE.test(query);
}

export function extractTemporalPeriodTokens(query: string): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const match of query.matchAll(ASCII_WORD_RE)) {
    const word = match[0].toLowerCase();
    if (MONTH_TOKEN_RE.test(word)) tokens.add(word);
  }
  for (const match of query.matchAll(YEAR_TOKEN_RE)) {
    tokens.add(match[0]);
  }
  for (const month of extractCjkMonthTokens(query)) {
    tokens.add(month);
  }
  return tokens;
}

function extractCjkMonthTokens(text: string): ReadonlySet<string> {
  const months = new Set<string>();
  for (const match of text.matchAll(CJK_MONTH_RE)) {
    const num = match[1] ?? match[2];
    if (num !== undefined) months.add(`${num}月`);
  }
  return months;
}

export function matchesTemporalPeriod(
  docTokens: ReadonlySet<string>,
  periodTokens: ReadonlySet<string>,
  content: string,
): boolean {
  if (periodTokens.size === 0) return false;
  let contentCjkMonths: ReadonlySet<string> | undefined;
  for (const tok of periodTokens) {
    if (docTokens.has(tok)) return true;
    if (tok.endsWith('月')) {
      contentCjkMonths ??= extractCjkMonthTokens(content);
      if (contentCjkMonths.has(tok)) return true;
    }
  }
  return false;
}

export interface TemporalNeighborRow {
  docKey: string;
  teamId: string;
  projectId: string | null;
  scope: string;
  relPath: string;
  title: string;
  content: string;
  rank: number;
  updatedAt: number;
  sha256: string;
  size: number;
}

export function fetchTemporalNeighbors(
  sqlite: BetterSqlite3.Database,
  input: {
    teamId: string;
    query: string;
    anchorUpdatedAt: number;
    existingDocKeys: ReadonlySet<string>;
    scopeSql: string;
    scopeParams: readonly unknown[];
  },
): Array<TemporalNeighborRow & { superseded: boolean; score: number }> {
  const windowStart = input.anchorUpdatedAt - TEMPORAL_NEIGHBOR_WINDOW_MS;
  const windowEnd = input.anchorUpdatedAt + TEMPORAL_NEIGHBOR_WINDOW_MS;
  const rows = sqlite
    .prepare(
      `SELECT f.docKey, f.teamId, f.projectId, f.scope, f.relPath, f.title, f.content,
              m.updatedAt, m.sha256, m.size, 0 AS rank
       FROM memory_fts f
       JOIN memory_fts_meta m ON m.docKey = f.docKey
       WHERE f.teamId = ?
         AND f.relPath != 'MEMORY.md'
         AND m.updatedAt BETWEEN ? AND ?
         ${input.scopeSql}`,
    )
    .all(input.teamId, windowStart, windowEnd, ...input.scopeParams) as TemporalNeighborRow[];
  return rows
    .filter(
      (row) =>
        !input.existingDocKeys.has(row.docKey) &&
        !isFullySupersededMemoryDoc(row.content) &&
        !isNonAuthoritativeMemoryDoc(row.content, input.query),
    )
    .map((row) => ({
      ...row,
      superseded: false,
      score:
        TEMPORAL_NEIGHBOR_BASE_SCORE *
        Math.exp(-Math.abs(row.updatedAt - input.anchorUpdatedAt) / TEMPORAL_NEIGHBOR_WINDOW_MS),
    }))
    .sort(
      (a, b) =>
        a.score - b.score || b.updatedAt - a.updatedAt || a.relPath.localeCompare(b.relPath),
    );
}
