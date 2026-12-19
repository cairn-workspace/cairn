import { and, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { taskMatchesQuery } from './coordinator-task-list.js';
import { extractText } from './helpers.js';

const SCAN_LIMIT = 4000;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 10;
const SNIPPET_CHARS = 240;

export interface HistoryHit {
  readonly role: 'user' | 'assistant';
  readonly at: string;
  readonly thread: string | null;
  readonly sameThread: boolean;
  readonly text: string;
}

export interface HistorySearchResult {
  readonly summary: string;
  readonly hits: readonly HistoryHit[];
}

function snippet(text: string, tokens: readonly string[]): string {
  const chars = [...text];
  if (chars.length <= SNIPPET_CHARS) return text;
  const lower = text.toLowerCase();
  const first = tokens
    .map((token) => lower.indexOf(token))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0];
  const startUnits = Math.max(0, (first ?? 0) - 60);
  const start = [...text.slice(0, startUnits)].length;
  const piece = chars.slice(start, start + SNIPPET_CHARS).join('');
  return `${start > 0 ? '…' : ''}${piece}${start + SNIPPET_CHARS < chars.length ? '…' : ''}`;
}

export function searchCoordinatorHistory(
  db: Db,
  input: {
    readonly teamId: string;
    readonly threadId?: string | null;
    readonly query: string;
    readonly limit?: number;
  },
): HistorySearchResult {
  const query = input.query.trim();
  if (query === '') throw new HttpError(400, 'search_history requires query');
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? DEFAULT_LIMIT), 1), MAX_LIMIT);
  const threads = db
    .select({ id: chiefThread.id, title: chiefThread.title })
    .from(chiefThread)
    .where(eq(chiefThread.teamId, input.teamId))
    .all();
  if (threads.length === 0) return { summary: 'Nothing earlier matches.', hits: [] };
  const titleOf = new Map(threads.map((row) => [row.id, row.title ?? null]));
  const rows = db
    .select({
      threadId: chiefMessage.threadId,
      role: chiefMessage.role,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(
      and(
        inArray(
          chiefMessage.threadId,
          threads.map((row) => row.id),
        ),
        inArray(chiefMessage.role, ['user', 'assistant']),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .limit(SCAN_LIMIT)
    .all();

  const tokens = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const scored: Array<{ score: number; at: number; hit: HistoryHit }> = [];
  for (const row of rows) {
    const text = extractText(row.content)?.trim() ?? '';
    if (text === '' || text === '<noop/>') continue;
    const score = tokens.filter((token) => taskMatchesQuery(text, token)).length;
    if (score === 0) continue;
    const sameThread = input.threadId != null && row.threadId === input.threadId;
    scored.push({
      score: score + (sameThread ? 0.5 : 0),
      at: row.createdAt,
      hit: {
        role: row.role === 'user' ? 'user' : 'assistant',
        at: new Date(row.createdAt).toISOString(),
        thread: titleOf.get(row.threadId) ?? null,
        sameThread,
        text: snippet(text, tokens),
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || b.at - a.at);
  const hits = scored.slice(0, limit).map((entry) => entry.hit);
  const summary =
    hits.length === 0
      ? 'Nothing earlier matches. Say you do not have it on record; do not guess a value.'
      : `${hits.length} earlier message${hits.length === 1 ? '' : 's'} match. Quote what the owner said; if they disagree, the newest owner message wins.`;
  return { summary, hits };
}
