import { TOOL_NAMES } from '@cairn/shared';
import type BetterSqlite3 from 'better-sqlite3';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { buildBigramMatchQuery, tokenizeCjkBigrams } from '../../memory/cjk-fts5.js';
import { messageFileReferences } from '../../runtime/conversations/message-file-references.js';
import { taskMatchesQuery } from './coordinator-task-list.js';
import { extractText } from './helpers.js';
import { basenameOf, collectToolFilePaths, normalizeFilePath } from './thread-search-files.js';

interface MetaRow {
  threadId: string;
  teamId: string;
  projectId: string | null;
  title: string;
  messageCount: number;
  lastMessageId: string | null;
  lastUpdatedAt: number;
}

interface FtsRow {
  threadId: string;
  title: string;
  content: string;
  projectId: string | null;
  score: number;
}

const TEXT_FILE_PATH_RE =
  /(?:^|[\s`"'([{])(\.?\/?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,10})(?=$|[\s`"',.;:!?)\]}])/g;

export function extractTouchedFilesFromContent(content: unknown): string[] {
  const out = new Set<string>();
  for (const ref of messageFileReferences(content)) {
    const norm = normalizeFilePath(ref);
    if (norm !== null) out.add(norm);
  }
  const plainText = extractText(content);
  if (plainText !== null) {
    for (const match of plainText.matchAll(TEXT_FILE_PATH_RE)) {
      const candidate = match[1];
      if (candidate !== undefined) {
        const norm = normalizeFilePath(candidate);
        if (norm !== null) out.add(norm);
      }
    }
  }
  collectToolFilePaths(content, out);
  return [...out].sort();
}

function ftsTableState(sqlite: BetterSqlite3.Database): 'missing' | 'fts5' | 'wrong' {
  const row = sqlite
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'thread_search_fts'")
    .get() as { sql: string } | undefined;
  if (row === undefined) return 'missing';
  return row.sql.toLowerCase().includes('using fts5') ? 'fts5' : 'wrong';
}

function sqliteOf(db: Db): BetterSqlite3.Database {
  if ('$client' in db) {
    return db.$client as BetterSqlite3.Database;
  }
  throw new Error('SQLite client unavailable on Db');
}

export function ensureThreadSearchIndex(db: Db): void {
  const sqlite = sqliteOf(db);
  sqlite.exec(`CREATE TABLE IF NOT EXISTS thread_search_meta (
    threadId text PRIMARY KEY NOT NULL,
    teamId text NOT NULL,
    projectId text,
    title text NOT NULL,
    messageCount integer NOT NULL,
    lastMessageId text,
    lastUpdatedAt integer NOT NULL,
    indexedAt integer NOT NULL
  )`);
  sqlite.exec(
    'CREATE INDEX IF NOT EXISTS thread_search_meta_scope_idx ON thread_search_meta (teamId, projectId, lastUpdatedAt)',
  );
  sqlite.exec(`CREATE TABLE IF NOT EXISTS thread_touched_file (
    threadId text NOT NULL,
    teamId text NOT NULL,
    projectId text,
    filePath text NOT NULL,
    filePathLower text NOT NULL,
    basenameLower text NOT NULL,
    lastSeenAt integer NOT NULL,
    PRIMARY KEY (threadId, filePath)
  )`);
  sqlite.exec(
    'CREATE INDEX IF NOT EXISTS thread_touched_file_path_idx ON thread_touched_file (teamId, filePathLower)',
  );
  sqlite.exec(
    'CREATE INDEX IF NOT EXISTS thread_touched_file_base_idx ON thread_touched_file (teamId, basenameLower)',
  );
  sqlite.exec(
    'CREATE INDEX IF NOT EXISTS thread_touched_file_proj_idx ON thread_touched_file (teamId, projectId, filePathLower)',
  );
  const state = ftsTableState(sqlite);
  if (state === 'wrong') sqlite.exec('DROP TABLE thread_search_fts');
  if (state !== 'fts5') {
    sqlite.exec(`CREATE VIRTUAL TABLE thread_search_fts USING fts5(
      threadId UNINDEXED,
      teamId UNINDEXED,
      projectId UNINDEXED,
      title,
      content,
      terms,
      tokenize='unicode61'
    )`);
  }
}

export function syncTeamThreadSearchIndex(db: Db, teamId: string): void {
  ensureThreadSearchIndex(db);
  const sqlite = sqliteOf(db);

  const threads = db
    .select({
      id: chiefThread.id,
      teamId: chiefThread.teamId,
      projectId: chiefThread.projectId,
      title: chiefThread.title,
      updatedAt: chiefThread.updatedAt,
    })
    .from(chiefThread)
    .where(eq(chiefThread.teamId, teamId))
    .all();

  const existingMeta = sqlite
    .prepare(
      'SELECT threadId, teamId, projectId, title, messageCount, lastMessageId, lastUpdatedAt FROM thread_search_meta WHERE teamId = ?',
    )
    .all(teamId) as MetaRow[];
  const existingById = new Map(existingMeta.map((row) => [row.threadId, row]));
  const liveIds = new Set(threads.map((t) => t.id));
  const staleIds = existingMeta.filter((row) => !liveIds.has(row.threadId)).map((r) => r.threadId);

  const msgSummaryRows = sqlite
    .prepare(
      `SELECT m.threadId AS threadId, COUNT(*) AS messageCount, MAX(m.createdAt) AS maxCreatedAt,
        (SELECT m2.id FROM chief_message m2 WHERE m2.threadId = m.threadId AND m2.role IN ('user', 'assistant') ORDER BY m2.createdAt DESC, m2.rowid DESC LIMIT 1) AS lastMessageId
       FROM chief_message m
       INNER JOIN chief_thread t ON t.id = m.threadId
       WHERE t.teamId = ? AND m.role IN ('user', 'assistant')
       GROUP BY m.threadId`,
    )
    .all(teamId) as Array<{
    threadId: string;
    messageCount: number;
    maxCreatedAt: number | null;
    lastMessageId: string | null;
  }>;
  const summaryById = new Map(msgSummaryRows.map((row) => [row.threadId, row]));

  const toReindex = threads.filter((t) => {
    const prev = existingById.get(t.id);
    const sum = summaryById.get(t.id);
    const msgCount = sum?.messageCount ?? 0;
    const lastMsgId = sum?.lastMessageId ?? null;
    const lastUpd = Math.max(t.updatedAt, sum?.maxCreatedAt ?? 0);
    if (prev === undefined) return true;
    return (
      prev.title !== t.title ||
      prev.projectId !== (t.projectId ?? null) ||
      prev.messageCount !== msgCount ||
      prev.lastMessageId !== lastMsgId ||
      prev.lastUpdatedAt !== lastUpd
    );
  });

  if (staleIds.length === 0 && toReindex.length === 0) return;

  const deleteMeta = sqlite.prepare('DELETE FROM thread_search_meta WHERE threadId = ?');
  const deleteFts = sqlite.prepare('DELETE FROM thread_search_fts WHERE threadId = ?');
  const deleteFiles = sqlite.prepare('DELETE FROM thread_touched_file WHERE threadId = ?');
  const insertMeta = sqlite.prepare(
    'INSERT OR REPLACE INTO thread_search_meta (threadId, teamId, projectId, title, messageCount, lastMessageId, lastUpdatedAt, indexedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const insertFts = sqlite.prepare(
    'INSERT INTO thread_search_fts (threadId, teamId, projectId, title, content, terms) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const insertFile = sqlite.prepare(
    'INSERT OR REPLACE INTO thread_touched_file (threadId, teamId, projectId, filePath, filePathLower, basenameLower, lastSeenAt) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  const now = Date.now();
  const tx = sqlite.transaction(() => {
    for (const id of staleIds) {
      deleteMeta.run(id);
      deleteFts.run(id);
      deleteFiles.run(id);
    }

    for (const t of toReindex) {
      const messages = db
        .select({
          id: chiefMessage.id,
          role: chiefMessage.role,
          content: chiefMessage.content,
          createdAt: chiefMessage.createdAt,
        })
        .from(chiefMessage)
        .where(
          and(eq(chiefMessage.threadId, t.id), inArray(chiefMessage.role, ['user', 'assistant'])),
        )
        .orderBy(asc(chiefMessage.createdAt))
        .all();

      const textParts: string[] = [];
      const fileSeen = new Map<string, number>();
      for (const msg of messages) {
        const text = extractText(msg.content)?.trim() ?? '';
        if (text !== '' && text !== '<noop/>') textParts.push(text);
        for (const filePath of extractTouchedFilesFromContent(msg.content)) {
          const prevSeen = fileSeen.get(filePath) ?? 0;
          if (msg.createdAt >= prevSeen) fileSeen.set(filePath, msg.createdAt);
        }
      }

      const combinedContent = textParts.join('\n');
      const terms = tokenizeCjkBigrams(`${t.title}\n${combinedContent}`).join(' ');
      const lastMsg = messages[messages.length - 1];
      const lastUpd = Math.max(t.updatedAt, lastMsg?.createdAt ?? 0);

      deleteFts.run(t.id);
      deleteFiles.run(t.id);
      insertMeta.run(
        t.id,
        t.teamId,
        t.projectId ?? null,
        t.title,
        messages.length,
        lastMsg?.id ?? null,
        lastUpd,
        now,
      );
      insertFts.run(t.id, t.teamId, t.projectId ?? null, t.title, combinedContent, terms);
      for (const [filePath, seenAt] of fileSeen.entries()) {
        const lower = filePath.toLowerCase();
        insertFile.run(
          t.id,
          t.teamId,
          t.projectId ?? null,
          filePath,
          lower,
          basenameOf(lower),
          seenAt,
        );
      }
    }
  });
  tx();
}

const HISTORY_DEFAULT_LIMIT = 5;
const HISTORY_MAX_LIMIT = 10;
const HISTORY_SNIPPET_CHARS = 240;

export interface HistoryHit {
  readonly id: string;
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

function historySnippet(text: string, tokens: readonly string[]): string {
  const chars = [...text];
  if (chars.length <= HISTORY_SNIPPET_CHARS) return text;
  const lower = text.toLowerCase();
  const first = tokens
    .map((token) => lower.indexOf(token))
    .filter((index) => index >= 0)
    .sort((a, b) => a - b)[0];
  const startUnits = Math.max(0, (first ?? 0) - 60);
  const start = [...text.slice(0, startUnits)].length;
  const piece = chars.slice(start, start + HISTORY_SNIPPET_CHARS).join('');
  return `${start > 0 ? '…' : ''}${piece}${start + HISTORY_SNIPPET_CHARS < chars.length ? '…' : ''}`;
}

/** What an empty search of the history or of the memory answers. */
export const NOTHING_ON_RECORD = `Nothing on record matches. A value the owner once gave: say so, do not guess one. A file of a project: it is in the repository, call \`${TOOL_NAMES.dispatchTask}\` now to look there.`;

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
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? HISTORY_DEFAULT_LIMIT), 1),
    HISTORY_MAX_LIMIT,
  );
  syncTeamThreadSearchIndex(db, input.teamId);
  const sqlite = sqliteOf(db);
  const metaRows = sqlite
    .prepare(
      'SELECT threadId, title FROM thread_search_meta WHERE teamId = ? ORDER BY lastUpdatedAt DESC',
    )
    .all(input.teamId) as Array<{ threadId: string; title: string }>;
  if (metaRows.length === 0) return { summary: NOTHING_ON_RECORD, hits: [] };

  const titleOf = new Map(
    metaRows.map((row) => [row.threadId, row.title === '' ? null : row.title]),
  );
  const tokens = query.toLowerCase().split(/\s+/u).filter(Boolean);
  const tokenExprs = tokens
    .map((token) => buildBigramMatchQuery(token))
    .filter((expr) => expr !== '');

  let candidateThreadIds: string[];
  if (tokenExprs.length > 0 && tokenExprs.length === tokens.length) {
    const matchExpr = tokenExprs.map((expr) => `(${expr})`).join(' OR ');
    const ftsRows = sqlite
      .prepare(
        'SELECT threadId FROM thread_search_fts WHERE thread_search_fts MATCH ? AND teamId = ? ORDER BY bm25(thread_search_fts) ASC LIMIT 64',
      )
      .all(matchExpr, input.teamId) as Array<{ threadId: string }>;
    candidateThreadIds = ftsRows.map((row) => row.threadId).filter((id) => titleOf.has(id));
  } else {
    candidateThreadIds = metaRows.map((row) => row.threadId);
  }
  if (candidateThreadIds.length === 0) {
    return { summary: NOTHING_ON_RECORD, hits: [] };
  }

  const rows = db
    .select({
      id: chiefMessage.id,
      threadId: chiefMessage.threadId,
      role: chiefMessage.role,
      content: chiefMessage.content,
      createdAt: chiefMessage.createdAt,
    })
    .from(chiefMessage)
    .where(
      and(
        inArray(chiefMessage.threadId, candidateThreadIds),
        inArray(chiefMessage.role, ['user', 'assistant']),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .all();

  // Rows are newest first: the newest owner message of the asking thread is the question itself.
  const askedAt =
    rows.find((row) => row.threadId === input.threadId && row.role === 'user')?.createdAt ??
    Number.POSITIVE_INFINITY;
  const scored: Array<{ score: number; at: number; hit: HistoryHit }> = [];
  for (const row of rows) {
    const text = extractText(row.content)?.trim() ?? '';
    if (text === '') continue;
    const score = tokens.filter((token) => taskMatchesQuery(text, token)).length;
    if (score === 0) continue;
    const sameThread = input.threadId != null && row.threadId === input.threadId;
    scored.push({
      score: score + (sameThread ? 0.5 : 0),
      at: row.createdAt,
      hit: {
        id: row.id,
        role: row.role === 'user' ? 'user' : 'assistant',
        at: new Date(row.createdAt).toISOString(),
        thread: titleOf.get(row.threadId) ?? null,
        sameThread,
        text: historySnippet(text, tokens),
      },
    });
  }
  scored.sort((a, b) => b.score - a.score || b.at - a.at);
  const found = scored.slice(0, limit);
  const hits = found.map((entry) => entry.hit);
  const earlier = found.filter((entry) => !(entry.hit.sameThread && entry.at >= askedAt)).length;
  const summary =
    earlier === 0
      ? NOTHING_ON_RECORD
      : `${earlier} earlier message${earlier === 1 ? '' : 's'} match. Quote what the owner said; if they disagree, the newest owner message wins.`;
  return { summary, hits };
}
