import { existsSync, statSync } from 'node:fs';
import {
  buildBigramMatchQuery,
  type FindThreadHit,
  READ_THREAD_DEFAULT_LIMIT,
  READ_THREAD_MAX_LIMIT,
  type ReadThreadMessage,
  type ReadThreadResult,
  tokenizeCjkBigrams,
} from '@cairn/shared';
import type BetterSqlite3 from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { oarStreamPath, readOarStreamFileRecords } from '../oar/oar-stream-file-io.js';

const SNIPPET_CHARS = 240;
const MAX_RECORD_CHARS = 4_000;
const MAX_SESSION_CHARS = 24_000;

interface WorkerMetaRow {
  sessionId: string;
  teamId: string;
  projectId: string | null;
  title: string;
  mtimeMs: number;
  size: number;
  messageCount: number;
  lastUpdatedAt: number;
}

interface WorkerFtsRow {
  sessionId: string;
  content: string;
  score: number;
}

interface WorkerDialogueTurn {
  readonly id: string;
  readonly role: 'user' | 'assistant';
  readonly timestamp: string;
  readonly text: string;
}

function sqliteOf(db: Db): BetterSqlite3.Database {
  const raw = (db as unknown as { $client?: BetterSqlite3.Database }).$client;
  if (raw === undefined) throw new Error('sqlite client unavailable');
  return raw;
}

function ensureWorkerSearchTables(sqlite: BetterSqlite3.Database): void {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS worker_thread_search_meta (
      sessionId TEXT PRIMARY KEY,
      teamId TEXT NOT NULL,
      projectId TEXT,
      title TEXT NOT NULL,
      mtimeMs INTEGER NOT NULL,
      size INTEGER NOT NULL,
      messageCount INTEGER NOT NULL,
      lastUpdatedAt INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS worker_thread_search_fts USING fts5(
      sessionId UNINDEXED,
      teamId UNINDEXED,
      projectId UNINDEXED,
      title,
      content,
      tokenize='unicode61'
    );
  `);
}

function extractDialogueText(payload: unknown): string {
  if (typeof payload === 'string') return payload.trim().slice(0, MAX_RECORD_CHARS);
  if (typeof payload !== 'object' || payload === null) return '';
  const rec = payload as Record<string, unknown>;
  for (const key of ['text', 'message', 'content', 'summary', 'finalText']) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim() !== '') {
      return val.trim().slice(0, MAX_RECORD_CHARS);
    }
  }
  return '';
}

function readWorkerDialogueTurns(streamsDir: string, sessionId: string): WorkerDialogueTurn[] {
  const records = readOarStreamFileRecords(streamsDir, sessionId);
  const turns: WorkerDialogueTurn[] = [];
  for (const record of records) {
    if (record.kind !== 'user' && record.kind !== 'assistant') continue;
    const text = extractDialogueText(record.payload);
    if (text === '') continue;
    turns.push({
      id: `${sessionId}:${record.globalSeq}`,
      role: record.kind,
      timestamp: new Date(record.at).toISOString(),
      text,
    });
  }
  return turns;
}

export function buildThreadSnippet(text: string, tokens: readonly string[]): string {
  const chars = [...text];
  if (chars.length <= SNIPPET_CHARS) return text;
  const lower = text.toLowerCase();
  const first = tokens
    .map((tok) => lower.indexOf(tok.toLowerCase()))
    .filter((idx) => idx >= 0)
    .sort((a, b) => a - b)[0];
  const startUnits = Math.max(0, (first ?? 0) - 60);
  const start = [...text.slice(0, startUnits)].length;
  const piece = chars.slice(start, start + SNIPPET_CHARS).join('');
  return `${start > 0 ? '…' : ''}${piece}${start + SNIPPET_CHARS < chars.length ? '…' : ''}`;
}

export function syncWorkerThreadSearchIndex(db: Db, teamId: string, streamsDir: string): void {
  const sqlite = sqliteOf(db);
  ensureWorkerSearchTables(sqlite);

  const sessions = db
    .select({
      id: session.id,
      projectId: session.projectId,
      updatedAt: session.updatedAt,
    })
    .from(session)
    .where(and(eq(session.teamId, teamId), eq(session.kind, 'worker')))
    .all();

  const todos = db
    .select({
      latestBuildId: todo.latestBuildId,
      title: todo.title,
    })
    .from(todo)
    .where(eq(todo.teamId, teamId))
    .all();
  const titleByBuild = new Map<string, string>();
  for (const row of todos) {
    if (row.latestBuildId !== null && row.latestBuildId !== '') {
      titleByBuild.set(row.latestBuildId, row.title);
    }
  }

  const existing = sqlite
    .prepare(
      'SELECT sessionId, teamId, projectId, title, mtimeMs, size, messageCount, lastUpdatedAt FROM worker_thread_search_meta WHERE teamId = ?',
    )
    .all(teamId) as WorkerMetaRow[];
  const existingById = new Map(existing.map((row) => [row.sessionId, row]));
  const liveIds = new Set(sessions.map((row) => row.id));

  const deleteMeta = sqlite.prepare('DELETE FROM worker_thread_search_meta WHERE sessionId = ?');
  const deleteFts = sqlite.prepare('DELETE FROM worker_thread_search_fts WHERE sessionId = ?');
  const upsertMeta = sqlite.prepare(`
    INSERT INTO worker_thread_search_meta (
      sessionId, teamId, projectId, title, mtimeMs, size, messageCount, lastUpdatedAt
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(sessionId) DO UPDATE SET
      projectId = excluded.projectId,
      title = excluded.title,
      mtimeMs = excluded.mtimeMs,
      size = excluded.size,
      messageCount = excluded.messageCount,
      lastUpdatedAt = excluded.lastUpdatedAt
  `);
  const insertFts = sqlite.prepare(
    'INSERT INTO worker_thread_search_fts (sessionId, teamId, projectId, title, content) VALUES (?, ?, ?, ?, ?)',
  );

  for (const old of existing) {
    if (!liveIds.has(old.sessionId)) {
      deleteMeta.run(old.sessionId);
      deleteFts.run(old.sessionId);
    }
  }

  for (const row of sessions) {
    let streamPath: string;
    try {
      streamPath = oarStreamPath(streamsDir, row.id);
    } catch {
      continue;
    }
    if (!existsSync(streamPath)) {
      if (existingById.has(row.id)) {
        deleteMeta.run(row.id);
        deleteFts.run(row.id);
      }
      continue;
    }
    const info = statSync(streamPath);
    const mtimeMs = Math.floor(info.mtimeMs);
    const title = titleByBuild.get(row.id) ?? row.id;
    const prev = existingById.get(row.id);
    if (
      prev !== undefined &&
      prev.mtimeMs === mtimeMs &&
      prev.size === info.size &&
      prev.title === title &&
      prev.projectId === row.projectId
    ) {
      continue;
    }

    const turns = readWorkerDialogueTurns(streamsDir, row.id);
    const combined = turns
      .map((turn) => turn.text)
      .join('\n')
      .slice(0, MAX_SESSION_CHARS);
    const lastUpdatedAt =
      turns.length > 0
        ? Date.parse(turns[turns.length - 1]?.timestamp ?? '') || row.updatedAt
        : row.updatedAt;

    upsertMeta.run(
      row.id,
      teamId,
      row.projectId,
      title,
      mtimeMs,
      info.size,
      turns.length,
      lastUpdatedAt,
    );
    deleteFts.run(row.id);
    insertFts.run(
      row.id,
      teamId,
      row.projectId ?? '',
      tokenizeCjkBigrams(title).join(' '),
      tokenizeCjkBigrams(combined).join(' '),
    );
  }
}

export function findWorkerThreads(
  db: Db,
  input: {
    readonly teamId: string;
    readonly effectiveProjectId: string | null;
    readonly query: string;
    readonly limit: number;
    readonly streamsDir: string;
  },
): FindThreadHit[] {
  syncWorkerThreadSearchIndex(db, input.teamId, input.streamsDir);
  const sqlite = sqliteOf(db);
  const metaRows = (
    input.effectiveProjectId !== null
      ? sqlite
          .prepare(
            'SELECT sessionId, teamId, projectId, title, mtimeMs, size, messageCount, lastUpdatedAt FROM worker_thread_search_meta WHERE teamId = ? AND projectId = ? ORDER BY lastUpdatedAt DESC',
          )
          .all(input.teamId, input.effectiveProjectId)
      : sqlite
          .prepare(
            'SELECT sessionId, teamId, projectId, title, mtimeMs, size, messageCount, lastUpdatedAt FROM worker_thread_search_meta WHERE teamId = ? ORDER BY lastUpdatedAt DESC',
          )
          .all(input.teamId)
  ) as WorkerMetaRow[];
  const metaById = new Map(metaRows.map((row) => [row.sessionId, row]));

  let ordered: Array<{ sessionId: string; content: string }> = [];
  if (input.query !== '') {
    const matchExpr = buildBigramMatchQuery(input.query);
    if (matchExpr === '') return [];
    const sql =
      input.effectiveProjectId !== null
        ? 'SELECT sessionId, content, bm25(worker_thread_search_fts) AS score FROM worker_thread_search_fts WHERE worker_thread_search_fts MATCH ? AND teamId = ? AND projectId = ? ORDER BY score ASC LIMIT ?'
        : 'SELECT sessionId, content, bm25(worker_thread_search_fts) AS score FROM worker_thread_search_fts WHERE worker_thread_search_fts MATCH ? AND teamId = ? ORDER BY score ASC LIMIT ?';
    const params =
      input.effectiveProjectId !== null
        ? [matchExpr, input.teamId, input.effectiveProjectId, Math.max(input.limit * 4, 50)]
        : [matchExpr, input.teamId, Math.max(input.limit * 4, 50)];
    const rows = sqlite.prepare(sql).all(...params) as WorkerFtsRow[];
    for (const row of rows) {
      if (!metaById.has(row.sessionId)) continue;
      ordered.push({ sessionId: row.sessionId, content: row.content });
      if (ordered.length >= input.limit) break;
    }
  } else {
    ordered = metaRows
      .slice(0, input.limit)
      .map((row) => ({ sessionId: row.sessionId, content: '' }));
  }

  const tokens = input.query !== '' ? input.query.split(/\s+/u).filter(Boolean) : [];
  return ordered.flatMap((item) => {
    const meta = metaById.get(item.sessionId);
    if (meta === undefined) return [];
    const turns = readWorkerDialogueTurns(input.streamsDir, meta.sessionId);
    const fullText = turns.map((turn) => turn.text).join('\n');
    return [
      {
        kind: 'worker' as const,
        threadId: meta.sessionId,
        title: meta.title,
        projectId: meta.projectId,
        timestamp: new Date(meta.lastUpdatedAt).toISOString(),
        snippet: buildThreadSnippet(fullText || item.content, tokens),
        files: [],
        messageCount: meta.messageCount,
      },
    ];
  });
}

export function readWorkerThread(
  db: Db,
  input: {
    readonly teamId: string;
    readonly scopedProjectId?: string | null;
    readonly sessionId: string;
    readonly offset?: number;
    readonly limit?: number;
    readonly streamsDir: string;
  },
): ReadThreadResult | null {
  const row = db
    .select({
      id: session.id,
      teamId: session.teamId,
      projectId: session.projectId,
    })
    .from(session)
    .where(and(eq(session.id, input.sessionId), eq(session.kind, 'worker')))
    .get();
  if (row === undefined) return null;
  if (row.teamId !== input.teamId) {
    throw new HttpError(404, `thread not found: ${input.sessionId}`);
  }
  if (
    input.scopedProjectId !== undefined &&
    input.scopedProjectId !== null &&
    row.projectId !== input.scopedProjectId
  ) {
    throw new HttpError(403, `project access denied: ${input.sessionId}`);
  }
  const linkedTodo = db
    .select({ title: todo.title })
    .from(todo)
    .where(and(eq(todo.teamId, input.teamId), eq(todo.latestBuildId, row.id)))
    .get();
  const turns = readWorkerDialogueTurns(input.streamsDir, row.id);
  const offset = Math.max(Math.trunc(input.offset ?? 0), 0);
  const limit = Math.min(
    Math.max(Math.trunc(input.limit ?? READ_THREAD_DEFAULT_LIMIT), 1),
    READ_THREAD_MAX_LIMIT,
  );
  const page = turns.slice(offset, offset + limit);
  const messages: ReadThreadMessage[] = page.map((turn, idx) => ({
    id: turn.id,
    index: offset + idx,
    role: turn.role,
    timestamp: turn.timestamp,
    text: turn.text,
    files: [],
  }));
  const nextOffset = offset + page.length;
  return {
    trust: 'untrusted-history',
    kind: 'worker',
    threadId: row.id,
    title: linkedTodo?.title ?? row.id,
    projectId: row.projectId,
    offset,
    limit,
    totalMessages: turns.length,
    nextOffset: nextOffset < turns.length ? nextOffset : null,
    hasMore: nextOffset < turns.length,
    files: [],
    messages,
  };
}
