import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { and, asc, eq, gt } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { session } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  listMemoryScope,
  listMemoryScopes,
  type MemoryDiskFile,
  type MemoryScope,
  memoryScopeRoot,
  protectedMemoryLineHashes,
  splitMemoryLines,
} from './memory-file-layout.js';
import {
  appendMemoryRemovedEntries,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  type MemoryFileDeps,
  purgeExpiredRemovedMemorySync,
  writeMemoryDocumentAtomic,
} from './memory-files.js';

export const AUTODREAM_MIN_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const AUTODREAM_MIN_NEW_SESSIONS = 5;
export const AUTODREAM_MAX_INDEX_LINES = MEMORY_INDEX_MAX_LINES;
export const AUTODREAM_MAX_INDEX_BYTES = MEMORY_INDEX_MAX_BYTES;
export const AUTODREAM_BACKGROUND_TICK_MS = 10 * 60 * 1000;

const AUTODREAM_STATE_FILE = '.autodream-state.json';
const AUTODREAM_LOCK_FILE = '.autodream.lock';
const AUTODREAM_LOCK_STALE_MS = 60_000;

const STALE_MARKER_RE = /\[(?:deprecated|stale|superseded)\]|(?:已废弃|已过时|不再使用)/i;
const STRIKETHROUGH_BULLET_RE = /^\s*[-*]\s*~~.+~~\s*$/;
const EXPIRES_DATE_RE = /(?:\bexpires\s*:\s*|\buntil\s+)(\d{4})-(\d{2})-(\d{2})\b/i;
const KEY_VALUE_BULLET_RE = /^\s*[-*]\s+([^:=：]{2,64}?)\s*(?::|：|=|->)\s*(.+)$/;
const BULLET_PREFIX_RE = /^\s*[-*]\s+/;
const TRAILING_PUNCT_RE = /[.。;；]+$/;

export interface AutoDreamState {
  version: 1;
  lastConsolidatedAt: number;
  lastSessionCreatedAt: number;
  totalRuns: number;
}

export type AutoDreamSkippedReason =
  | 'locked'
  | 'insufficient_sessions'
  | 'interval_not_elapsed'
  | 'no_memory_files';

export interface AutoDreamResult {
  scope: MemoryScope;
  consolidated: boolean;
  skippedReason?: AutoDreamSkippedReason;
  newSessionCount: number;
  duplicatesMerged: number;
  contradictionsPruned: number;
  stalePruned: number;
  indexTrimmedLines: number;
  filesTouched: string[];
  conflictsSkipped: number;
}

function lineHash(line: string): string {
  const normalized = line.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
}

function normalizeFragmentKey(line: string): string {
  return line
    .replace(BULLET_PREFIX_RE, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(TRAILING_PUNCT_RE, '');
}

function extractSubjectKey(line: string): string | null {
  const match = KEY_VALUE_BULLET_RE.exec(line);
  if (match === null) return null;
  const rawKey = (match[1] ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  if (rawKey.length < 2) return null;
  return rawKey;
}

function isStaleLine(line: string, now: number): boolean {
  if (STALE_MARKER_RE.test(line) || STRIKETHROUGH_BULLET_RE.test(line)) return true;
  const expiry = EXPIRES_DATE_RE.exec(line);
  if (expiry !== null) {
    const year = Number(expiry[1]);
    const month = Number(expiry[2]);
    const day = Number(expiry[3]);
    const expiresAt = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
    if (Number.isFinite(expiresAt) && expiresAt < now) return true;
  }
  return false;
}

function isStructuralLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('<!--');
}

function readAutoDreamState(scopeRoot: string): AutoDreamState {
  const path = join(scopeRoot, AUTODREAM_STATE_FILE);
  if (!existsSync(path)) {
    return { version: 1, lastConsolidatedAt: 0, lastSessionCreatedAt: 0, totalRuns: 0 };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<AutoDreamState>;
    if (parsed.version !== 1) {
      return { version: 1, lastConsolidatedAt: 0, lastSessionCreatedAt: 0, totalRuns: 0 };
    }
    return {
      version: 1,
      lastConsolidatedAt:
        typeof parsed.lastConsolidatedAt === 'number' && Number.isFinite(parsed.lastConsolidatedAt)
          ? parsed.lastConsolidatedAt
          : 0,
      lastSessionCreatedAt:
        typeof parsed.lastSessionCreatedAt === 'number' &&
        Number.isFinite(parsed.lastSessionCreatedAt)
          ? parsed.lastSessionCreatedAt
          : 0,
      totalRuns:
        typeof parsed.totalRuns === 'number' && Number.isFinite(parsed.totalRuns)
          ? parsed.totalRuns
          : 0,
    };
  } catch {
    return { version: 1, lastConsolidatedAt: 0, lastSessionCreatedAt: 0, totalRuns: 0 };
  }
}

function writeAutoDreamState(scopeRoot: string, state: AutoDreamState): void {
  mkdirSync(scopeRoot, { recursive: true, mode: 0o700 });
  const target = join(scopeRoot, AUTODREAM_STATE_FILE);
  const temp = join(
    dirname(target),
    `.autodream-state.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(temp, target);
    chmodSync(target, 0o600);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

function tryWithAutoDreamLock<T>(
  scopeRoot: string,
  fn: () => T,
): { acquired: true; value: T } | { acquired: false } {
  mkdirSync(scopeRoot, { recursive: true, mode: 0o700 });
  const lockPath = join(scopeRoot, AUTODREAM_LOCK_FILE);
  let fd: number | null = null;
  try {
    fd = openSync(lockPath, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    try {
      const st = lstatSync(lockPath);
      if (Date.now() - st.mtimeMs > AUTODREAM_LOCK_STALE_MS) {
        unlinkSync(lockPath);
        fd = openSync(lockPath, 'wx', 0o600);
      } else {
        return { acquired: false };
      }
    } catch {
      return { acquired: false };
    }
  }
  try {
    return { acquired: true, value: fn() };
  } finally {
    try {
      closeSync(fd);
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        void 0;
      }
    }
  }
}

function queryNewSessions(
  db: Db,
  scope: MemoryScope,
  afterCreatedAt: number,
): { count: number; earliestAt: number | null; latestAt: number | null } {
  const conditions = [eq(session.teamId, scope.teamId), gt(session.createdAt, afterCreatedAt)];
  if (scope.projectId !== undefined && scope.projectId !== null) {
    conditions.push(eq(session.projectId, scope.projectId));
  }
  const rows = db
    .select({ createdAt: session.createdAt })
    .from(session)
    .where(and(...conditions))
    .orderBy(asc(session.createdAt))
    .all();
  if (rows.length === 0) return { count: 0, earliestAt: null, latestAt: null };
  return {
    count: rows.length,
    earliestAt: rows[0]?.createdAt ?? null,
    latestAt: rows[rows.length - 1]?.createdAt ?? null,
  };
}

interface ConsolidatedDocument {
  content: string;
  duplicatesMerged: number;
  contradictionsPruned: number;
  stalePruned: number;
  indexTrimmedLines: number;
  prunedLines: string[];
}

function consolidateDocumentContent(
  doc: MemoryDiskFile,
  protectedHashes: ReadonlySet<string>,
  now: number,
  maxLines: number,
  maxBytes: number,
): ConsolidatedDocument {
  const rawLines = splitMemoryLines(doc.content);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  let duplicatesMerged = 0;
  let contradictionsPruned = 0;
  let stalePruned = 0;
  const prunedLines: string[] = [];

  const nonStale: Array<{ line: string; protected: boolean; structural: boolean }> = [];
  for (const line of rawLines) {
    const structural = isStructuralLine(line);
    const isProtected = !structural && protectedHashes.has(lineHash(line));
    if (!structural && !isProtected && isStaleLine(line, now)) {
      stalePruned += 1;
      prunedLines.push(line);
      continue;
    }
    nonStale.push({ line, protected: isProtected, structural });
  }

  const lastIndexByFragment = new Map<string, number>();
  const protectedFragmentKeys = new Set<string>();
  for (let i = 0; i < nonStale.length; i += 1) {
    const item = nonStale[i];
    if (item === undefined || item.structural) continue;
    const key = normalizeFragmentKey(item.line);
    if (key === '') continue;
    if (item.protected) protectedFragmentKeys.add(key);
    lastIndexByFragment.set(key, i);
  }

  const deduped: Array<{ line: string; protected: boolean; structural: boolean }> = [];
  const keptProtectedFragment = new Set<string>();
  for (let i = 0; i < nonStale.length; i += 1) {
    const item = nonStale[i];
    if (item === undefined) continue;
    if (item.structural) {
      deduped.push(item);
      continue;
    }
    const key = normalizeFragmentKey(item.line);
    if (key === '') {
      deduped.push(item);
      continue;
    }
    if (protectedFragmentKeys.has(key)) {
      if (item.protected && !keptProtectedFragment.has(key)) {
        keptProtectedFragment.add(key);
        deduped.push(item);
      } else {
        duplicatesMerged += 1;
      }
      continue;
    }
    if (lastIndexByFragment.get(key) === i) {
      deduped.push(item);
    } else {
      duplicatesMerged += 1;
    }
  }

  const lastIndexBySubject = new Map<string, number>();
  for (let i = 0; i < deduped.length; i += 1) {
    const item = deduped[i];
    if (item === undefined || item.structural) continue;
    const subject = extractSubjectKey(item.line);
    if (subject !== null) lastIndexBySubject.set(subject, i);
  }

  const resolved: Array<{ line: string; protected: boolean; structural: boolean }> = [];
  for (let i = 0; i < deduped.length; i += 1) {
    const item = deduped[i];
    if (item === undefined) continue;
    if (item.structural || item.protected) {
      resolved.push(item);
      continue;
    }
    const subject = extractSubjectKey(item.line);
    if (subject !== null && lastIndexBySubject.get(subject) !== i) {
      contradictionsPruned += 1;
      prunedLines.push(item.line);
      continue;
    }
    resolved.push(item);
  }

  let indexTrimmedLines = 0;
  if (doc.relPath === 'MEMORY.md') {
    const formatCurrent = () =>
      resolved.length === 0 ? '' : `${resolved.map((entry) => entry.line).join('\n')}\n`;
    while (resolved.length > maxLines || Buffer.byteLength(formatCurrent(), 'utf8') > maxBytes) {
      const dropIdx = resolved.findIndex((entry, idx) => {
        if (entry.protected) return false;
        if (idx === 0 && entry.line.trim().startsWith('#')) return false;
        return true;
      });
      if (dropIdx < 0) break;
      const [removed] = resolved.splice(dropIdx, 1);
      if (removed !== undefined && removed.line.trim() !== '') {
        prunedLines.push(removed.line);
      }
      indexTrimmedLines += 1;
    }
  }

  const content =
    resolved.length === 0 ? '' : `${resolved.map((entry) => entry.line).join('\n')}\n`;
  return {
    content,
    duplicatesMerged,
    contradictionsPruned,
    stalePruned,
    indexTrimmedLines,
    prunedLines,
  };
}

export function maybeRunAutoDream(
  deps: MemoryFileDeps,
  options: {
    scope: MemoryScope;
    now?: number;
    minIntervalMs?: number;
    minNewSessions?: number;
    maxIndexLines?: number;
    maxIndexBytes?: number;
  },
): AutoDreamResult {
  const now = options.now ?? nowMs();
  const minIntervalMs = options.minIntervalMs ?? AUTODREAM_MIN_INTERVAL_MS;
  const minNewSessions = options.minNewSessions ?? AUTODREAM_MIN_NEW_SESSIONS;
  const maxIndexLines = options.maxIndexLines ?? AUTODREAM_MAX_INDEX_LINES;
  const maxIndexBytes = options.maxIndexBytes ?? AUTODREAM_MAX_INDEX_BYTES;
  const scopeRoot = memoryScopeRoot(deps.dataDir, options.scope);

  const locked = tryWithAutoDreamLock(scopeRoot, () => {
    const state = readAutoDreamState(scopeRoot);
    if (state.lastConsolidatedAt > 0 && now - state.lastConsolidatedAt < minIntervalMs) {
      return {
        scope: options.scope,
        consolidated: false,
        skippedReason: 'interval_not_elapsed' as const,
        newSessionCount: 0,
        duplicatesMerged: 0,
        contradictionsPruned: 0,
        stalePruned: 0,
        indexTrimmedLines: 0,
        filesTouched: [],
        conflictsSkipped: 0,
      };
    }

    const sessions = queryNewSessions(deps.db, options.scope, state.lastSessionCreatedAt);
    if (sessions.count < minNewSessions) {
      return {
        scope: options.scope,
        consolidated: false,
        skippedReason: 'insufficient_sessions' as const,
        newSessionCount: sessions.count,
        duplicatesMerged: 0,
        contradictionsPruned: 0,
        stalePruned: 0,
        indexTrimmedLines: 0,
        filesTouched: [],
        conflictsSkipped: 0,
      };
    }

    const referenceTime =
      state.lastConsolidatedAt > 0 ? state.lastConsolidatedAt : (sessions.earliestAt ?? now);
    if (now - referenceTime < minIntervalMs) {
      return {
        scope: options.scope,
        consolidated: false,
        skippedReason: 'interval_not_elapsed' as const,
        newSessionCount: sessions.count,
        duplicatesMerged: 0,
        contradictionsPruned: 0,
        stalePruned: 0,
        indexTrimmedLines: 0,
        filesTouched: [],
        conflictsSkipped: 0,
      };
    }

    const files = listMemoryScope(deps.dataDir, options.scope).filter(
      (file) => file.relPath === 'MEMORY.md' || file.relPath.startsWith('memory/'),
    );
    if (files.length === 0) {
      writeAutoDreamState(scopeRoot, {
        version: 1,
        lastConsolidatedAt: now,
        lastSessionCreatedAt: sessions.latestAt ?? state.lastSessionCreatedAt,
        totalRuns: state.totalRuns + 1,
      });
      return {
        scope: options.scope,
        consolidated: false,
        skippedReason: 'no_memory_files' as const,
        newSessionCount: sessions.count,
        duplicatesMerged: 0,
        contradictionsPruned: 0,
        stalePruned: 0,
        indexTrimmedLines: 0,
        filesTouched: [],
        conflictsSkipped: 0,
      };
    }

    let duplicatesMerged = 0;
    let contradictionsPruned = 0;
    let stalePruned = 0;
    let indexTrimmedLines = 0;
    let conflictsSkipped = 0;
    const filesTouched: string[] = [];

    for (const file of files) {
      const protectedHashes = protectedMemoryLineHashes(scopeRoot, file.relPath);
      const consolidated = consolidateDocumentContent(
        file,
        protectedHashes,
        now,
        maxIndexLines,
        maxIndexBytes,
      );
      if (consolidated.content === file.content) continue;
      try {
        writeMemoryDocumentAtomic(deps, {
          scope: options.scope,
          relPath: file.relPath,
          content: consolidated.content,
          expectedBaseVersion: file.sha256,
          actor: 'coordinator',
        });
        if (consolidated.prunedLines.length > 0) {
          appendMemoryRemovedEntries(
            deps,
            options.scope,
            file.relPath,
            consolidated.prunedLines.join('\n'),
            now,
          );
        }
        duplicatesMerged += consolidated.duplicatesMerged;
        contradictionsPruned += consolidated.contradictionsPruned;
        stalePruned += consolidated.stalePruned;
        indexTrimmedLines += consolidated.indexTrimmedLines;
        filesTouched.push(file.relPath);
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) {
          conflictsSkipped += 1;
          continue;
        }
        throw error;
      }
    }

    purgeExpiredRemovedMemorySync(deps, { scope: options.scope, now });
    writeAutoDreamState(scopeRoot, {
      version: 1,
      lastConsolidatedAt: now,
      lastSessionCreatedAt: sessions.latestAt ?? state.lastSessionCreatedAt,
      totalRuns: state.totalRuns + 1,
    });

    return {
      scope: options.scope,
      consolidated: true,
      newSessionCount: sessions.count,
      duplicatesMerged,
      contradictionsPruned,
      stalePruned,
      indexTrimmedLines,
      filesTouched,
      conflictsSkipped,
    };
  });

  if (!locked.acquired) {
    return {
      scope: options.scope,
      consolidated: false,
      skippedReason: 'locked',
      newSessionCount: 0,
      duplicatesMerged: 0,
      contradictionsPruned: 0,
      stalePruned: 0,
      indexTrimmedLines: 0,
      filesTouched: [],
      conflictsSkipped: 0,
    };
  }
  return locked.value;
}

export function maybeRunAutoDreamForTeam(options: {
  db: Db;
  dataDir: string;
  teamId: string;
  now?: number;
  minIntervalMs?: number;
  minNewSessions?: number;
}): AutoDreamResult[] {
  const scopes = listMemoryScopes(options.dataDir, options.teamId);
  const normalizedScopes: MemoryScope[] = scopes.map((entry) => ({
    teamId: entry.teamId,
    projectId: entry.projectId ?? null,
    ...(entry.agentId !== undefined && entry.agentId !== null ? { agentId: entry.agentId } : {}),
  }));
  const hasTeamScope = normalizedScopes.some(
    (entry) =>
      entry.teamId === options.teamId &&
      (entry.projectId ?? null) === null &&
      (entry.agentId ?? null) === null,
  );
  const targets: MemoryScope[] = hasTeamScope
    ? normalizedScopes
    : [{ teamId: options.teamId, projectId: null }, ...normalizedScopes];
  return targets.map((scope) =>
    maybeRunAutoDream(
      { db: options.db, dataDir: options.dataDir },
      {
        scope,
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}),
        ...(options.minNewSessions !== undefined ? { minNewSessions: options.minNewSessions } : {}),
      },
    ),
  );
}
