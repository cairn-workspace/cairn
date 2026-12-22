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
  type AutoDreamConsolidationRunner,
  type AutoDreamFileSnapshot,
  type AutoDreamModelHint,
  type AutoDreamOrientation,
  type AutoDreamPhaseTrace,
  type AutoDreamRunnerContext,
  type AutoDreamRunnerOutput,
  type AutoDreamSemanticUpdate,
  type AutoDreamSignal,
  type AutoDreamSnapshotRecord,
  type AutoDreamUndoResult,
  type AutoDreamZombieReminder,
  createDefaultFileChecker,
  createDefaultZombieChecker,
  extractFileReferences,
  extractZombieReferences,
  formatIsoDateUtc,
  listAutoDreamSnapshots,
  type MemoryZombieReference,
  normalizeRelativeDates,
  preserveProtectedLines,
  recordAutoDreamSnapshot,
  undoAutoDreamSnapshot,
} from './memory-autodream-semantic.js';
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
import { MEMORY_TOPIC_MAX_BYTES, splitOversizedMemoryTopic } from './memory-topic-split.js';

export {
  type AutoDreamConsolidationRunner,
  type AutoDreamFileSnapshot,
  type AutoDreamModelHint,
  type AutoDreamOrientation,
  type AutoDreamPhaseTrace,
  type AutoDreamRunnerContext,
  type AutoDreamRunnerOutput,
  type AutoDreamSemanticUpdate,
  type AutoDreamSignal,
  type AutoDreamSnapshotRecord,
  type AutoDreamUndoResult,
  type AutoDreamZombieReminder,
  extractFileReferences,
  extractZombieReferences,
  listAutoDreamSnapshots,
  type MemoryZombieReference,
  normalizeRelativeDates,
  undoAutoDreamSnapshot,
};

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

function resolveTeamMemoryScopes(dataDir: string, teamId: string): MemoryScope[] {
  const scopes = listMemoryScopes(dataDir, teamId);
  const normalizedScopes: MemoryScope[] = scopes.map((entry) => ({
    teamId: entry.teamId,
    projectId: entry.projectId ?? null,
    ...(entry.agentId !== undefined && entry.agentId !== null ? { agentId: entry.agentId } : {}),
  }));
  const hasTeamScope = normalizedScopes.some(
    (entry) =>
      entry.teamId === teamId &&
      (entry.projectId ?? null) === null &&
      (entry.agentId ?? null) === null,
  );
  return hasTeamScope ? normalizedScopes : [{ teamId, projectId: null }, ...normalizedScopes];
}

export function maybeRunAutoDreamForTeam(options: {
  db: Db;
  dataDir: string;
  teamId: string;
  now?: number;
  minIntervalMs?: number;
  minNewSessions?: number;
}): AutoDreamResult[] {
  const targets = resolveTeamMemoryScopes(options.dataDir, options.teamId);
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

export interface AutoDreamAsyncResult extends AutoDreamResult {
  readonly mode: 'semantic' | 'deterministic-fallback' | 'deterministic';
  readonly modelUsed?: string;
  readonly fallbackUsed: boolean;
  readonly fallbackReason?: string;
  readonly datesNormalized: number;
  readonly deadRefsPruned: number;
  readonly zombieReminders: AutoDreamZombieReminder[];
  readonly oversizedTopicsSplit: string[];
  readonly snapshotId: string | null;
  readonly phases: AutoDreamPhaseTrace[];
}

export interface AutoDreamAsyncOptions {
  readonly scope: MemoryScope;
  readonly now?: number;
  readonly minIntervalMs?: number;
  readonly minNewSessions?: number;
  readonly maxIndexLines?: number;
  readonly maxIndexBytes?: number;
  readonly maxTopicBytes?: number;
  readonly model?: AutoDreamModelHint;
  readonly workspaceRoot?: string;
  readonly fileExists?: (refPath: string) => boolean;
  readonly symbolExists?: (refPath: string, symbol: string) => boolean;
  readonly flagExists?: (flag: string) => boolean;
  readonly consolidationRunner?: AutoDreamConsolidationRunner;
}

async function tryWithAutoDreamLockAsync<T>(
  scopeRoot: string,
  fn: () => Promise<T>,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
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
    return { acquired: true, value: await fn() };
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

function queryNewSessionsDetailed(
  db: Db,
  scope: MemoryScope,
  afterCreatedAt: number,
): { count: number; earliestAt: number | null; latestAt: number | null; recentIds: string[] } {
  const conditions = [eq(session.teamId, scope.teamId), gt(session.createdAt, afterCreatedAt)];
  if (scope.projectId !== undefined && scope.projectId !== null) {
    conditions.push(eq(session.projectId, scope.projectId));
  }
  const rows = db
    .select({ id: session.id, createdAt: session.createdAt })
    .from(session)
    .where(and(...conditions))
    .orderBy(asc(session.createdAt))
    .all();
  if (rows.length === 0) return { count: 0, earliestAt: null, latestAt: null, recentIds: [] };
  return {
    count: rows.length,
    earliestAt: rows[0]?.createdAt ?? null,
    latestAt: rows[rows.length - 1]?.createdAt ?? null,
    recentIds: rows.slice(-20).map((r) => r.id),
  };
}

function consolidateDocumentSemanticDeterministic(
  doc: MemoryDiskFile,
  protectedHashes: ReadonlySet<string>,
  now: number,
  maxLines: number,
  maxBytes: number,
  zombieExists: ((ref: MemoryZombieReference) => boolean) | null,
): ConsolidatedDocument & {
  datesNormalized: number;
  deadRefsPruned: number;
  zombieReminders: AutoDreamZombieReminder[];
} {
  const rawLines = splitMemoryLines(doc.content);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  let datesNormalized = 0;
  let deadRefsPruned = 0;
  const prunedDead: string[] = [];
  const zombieReminders: AutoDreamZombieReminder[] = [];
  const preprocessed: string[] = [];

  for (const line of rawLines) {
    const structural = isStructuralLine(line);
    const isProtected = !structural && protectedHashes.has(lineHash(line));
    if (!structural && zombieExists !== null) {
      const deadRefs = extractZombieReferences(line)
        .filter((ref) => !zombieExists(ref))
        .map((ref) => ref.raw);
      if (deadRefs.length > 0) {
        if (isProtected) {
          zombieReminders.push({ relPath: doc.relPath, line, deadRefs });
        } else {
          deadRefsPruned += 1;
          prunedDead.push(line);
          continue;
        }
      }
    }
    if (!structural && !isProtected) {
      const normalized = normalizeRelativeDates(line, now);
      datesNormalized += normalized.count;
      preprocessed.push(normalized.line);
    } else {
      preprocessed.push(line);
    }
  }

  const preContent = preprocessed.length === 0 ? '' : `${preprocessed.join('\n')}\n`;
  const base = consolidateDocumentContent(
    { ...doc, content: preContent },
    protectedHashes,
    now,
    maxLines,
    maxBytes,
  );
  return {
    ...base,
    prunedLines: [...prunedDead, ...base.prunedLines],
    datesNormalized,
    deadRefsPruned,
    zombieReminders,
  };
}

function emptySkippedAsyncResult(
  scope: MemoryScope,
  skippedReason: AutoDreamSkippedReason,
  newSessionCount: number,
): AutoDreamAsyncResult {
  return {
    scope,
    consolidated: false,
    skippedReason,
    newSessionCount,
    duplicatesMerged: 0,
    contradictionsPruned: 0,
    stalePruned: 0,
    indexTrimmedLines: 0,
    filesTouched: [],
    conflictsSkipped: 0,
    mode: 'deterministic',
    fallbackUsed: false,
    datesNormalized: 0,
    deadRefsPruned: 0,
    zombieReminders: [],
    oversizedTopicsSplit: [],
    snapshotId: null,
    phases: [],
  };
}

export async function maybeRunAutoDreamAsync(
  deps: MemoryFileDeps,
  options: AutoDreamAsyncOptions,
): Promise<AutoDreamAsyncResult> {
  const now = options.now ?? nowMs();
  const minIntervalMs = options.minIntervalMs ?? AUTODREAM_MIN_INTERVAL_MS;
  const minNewSessions = options.minNewSessions ?? AUTODREAM_MIN_NEW_SESSIONS;
  const maxIndexLines = options.maxIndexLines ?? AUTODREAM_MAX_INDEX_LINES;
  const maxIndexBytes = options.maxIndexBytes ?? AUTODREAM_MAX_INDEX_BYTES;
  const maxTopicBytes = options.maxTopicBytes ?? MEMORY_TOPIC_MAX_BYTES;
  const scopeRoot = memoryScopeRoot(deps.dataDir, options.scope);

  const locked = await tryWithAutoDreamLockAsync(scopeRoot, async () => {
    const state = readAutoDreamState(scopeRoot);
    if (state.lastConsolidatedAt > 0 && now - state.lastConsolidatedAt < minIntervalMs) {
      return emptySkippedAsyncResult(options.scope, 'interval_not_elapsed', 0);
    }

    const sessions = queryNewSessionsDetailed(deps.db, options.scope, state.lastSessionCreatedAt);
    if (sessions.count < minNewSessions) {
      return emptySkippedAsyncResult(options.scope, 'insufficient_sessions', sessions.count);
    }

    const referenceTime =
      state.lastConsolidatedAt > 0 ? state.lastConsolidatedAt : (sessions.earliestAt ?? now);
    if (now - referenceTime < minIntervalMs) {
      return emptySkippedAsyncResult(options.scope, 'interval_not_elapsed', sessions.count);
    }

    const phases: AutoDreamPhaseTrace[] = [];

    const p1Start = Date.now();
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
      return emptySkippedAsyncResult(options.scope, 'no_memory_files', sessions.count);
    }

    const protectedByPath = new Map<string, { hashes: ReadonlySet<string>; lines: string[] }>();
    const orientationFiles = files.map((file) => {
      const hashes = protectedMemoryLineHashes(scopeRoot, file.relPath);
      const rawLines = splitMemoryLines(file.content);
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
      const protectedLines = rawLines.filter(
        (line) => !isStructuralLine(line) && hashes.has(lineHash(line)),
      );
      protectedByPath.set(file.relPath, { hashes, lines: protectedLines });
      return {
        relPath: file.relPath,
        bytes: Buffer.byteLength(file.content, 'utf8'),
        lines: rawLines.length,
        sha256: file.sha256,
        protectedLines,
      };
    });
    const referenceDateIso = formatIsoDateUtc(now);
    const orientation: AutoDreamOrientation = {
      scope: options.scope,
      now,
      referenceDateIso,
      files: orientationFiles,
    };
    phases.push({
      phase: 'orientation',
      durationMs: Date.now() - p1Start,
      summary: `inspected ${files.length} memory file(s)`,
    });

    const p2Start = Date.now();
    const fileExists = createDefaultFileChecker(files, options.workspaceRoot, options.fileExists);
    const zombieExists = createDefaultZombieChecker(files, {
      ...(options.workspaceRoot !== undefined ? { workspaceRoot: options.workspaceRoot } : {}),
      ...(options.fileExists !== undefined ? { fileExists: options.fileExists } : {}),
      ...(options.symbolExists !== undefined ? { symbolExists: options.symbolExists } : {}),
      ...(options.flagExists !== undefined ? { flagExists: options.flagExists } : {}),
    });
    const relativeDateHits: Array<{ relPath: string; line: string }> = [];
    const deadFileRefs: Array<{ relPath: string; refPath: string; line: string }> = [];
    const oversizedTopics: Array<{ relPath: string; bytes: number }> = [];

    for (const file of files) {
      const bytes = Buffer.byteLength(file.content, 'utf8');
      if (file.relPath !== 'MEMORY.md' && bytes > maxTopicBytes) {
        oversizedTopics.push({ relPath: file.relPath, bytes });
      }
      const rawLines = splitMemoryLines(file.content);
      for (const line of rawLines) {
        if (isStructuralLine(line)) continue;
        if (normalizeRelativeDates(line, now).count > 0) {
          relativeDateHits.push({ relPath: file.relPath, line });
        }
        if (fileExists !== null) {
          for (const refPath of extractFileReferences(line)) {
            if (!fileExists(refPath)) {
              deadFileRefs.push({ relPath: file.relPath, refPath, line });
            }
          }
        }
      }
    }
    const signal: AutoDreamSignal = {
      newSessionCount: sessions.count,
      recentSessionIds: sessions.recentIds,
      relativeDateHits,
      deadFileRefs,
      oversizedTopics,
    };
    phases.push({
      phase: 'gather_signal',
      durationMs: Date.now() - p2Start,
      summary: `${sessions.count} sessions, ${relativeDateHits.length} relative date(s), ${deadFileRefs.length} dead ref(s), ${oversizedTopics.length} oversized topic(s)`,
    });

    const p3Start = Date.now();
    let mode: AutoDreamAsyncResult['mode'] = 'deterministic';
    let modelUsed: string | undefined;
    let fallbackUsed = false;
    let fallbackReason: string | undefined;
    const candidateByPath = new Map<
      string,
      {
        content: string;
        prunedLines: string[];
        duplicatesMerged: number;
        contradictionsPruned: number;
        stalePruned: number;
        datesNormalized: number;
        deadRefsPruned: number;
      }
    >();

    if (options.consolidationRunner !== undefined) {
      const runnerCtx: AutoDreamRunnerContext = {
        scope: options.scope,
        now,
        referenceDateIso,
        ...(options.model !== undefined ? { model: options.model } : {}),
        orientation,
        signal,
        files: files.map((f) => ({
          relPath: f.relPath,
          content: f.content,
          sha256: f.sha256,
          protectedLines: protectedByPath.get(f.relPath)?.lines ?? [],
        })),
        maxIndexLines,
        maxIndexBytes,
        maxTopicBytes,
      };
      try {
        const output = await options.consolidationRunner(runnerCtx);
        if (output !== null && typeof output === 'object' && Array.isArray(output.updates)) {
          mode = 'semantic';
          modelUsed = output.modelUsed ?? options.model?.model;
          const byPath = new Map(files.map((f) => [f.relPath, f]));
          for (const update of output.updates) {
            const orig = byPath.get(update.relPath);
            if (orig === undefined || typeof update.content !== 'string') continue;
            const protectedInfo = protectedByPath.get(orig.relPath);
            const guardedContent = preserveProtectedLines(
              update.content,
              protectedInfo?.lines ?? [],
            );
            candidateByPath.set(orig.relPath, {
              content: guardedContent,
              prunedLines: [...(update.removedLines ?? [])],
              duplicatesMerged: 0,
              contradictionsPruned: update.conflictsResolved ?? 0,
              stalePruned: 0,
              datesNormalized: update.normalizedDates ?? 0,
              deadRefsPruned: update.deadRefsPruned ?? 0,
            });
          }
        } else {
          fallbackUsed = true;
          mode = 'deterministic-fallback';
          fallbackReason = 'invalid_runner_output';
        }
      } catch (error) {
        fallbackUsed = true;
        mode = 'deterministic-fallback';
        fallbackReason = error instanceof Error ? error.name : 'runner_error';
      }
    }

    const zombieReminders: AutoDreamZombieReminder[] = [];
    if (mode !== 'semantic') {
      for (const file of files) {
        const protectedHashes = protectedByPath.get(file.relPath)?.hashes ?? new Set<string>();
        const det = consolidateDocumentSemanticDeterministic(
          file,
          protectedHashes,
          now,
          maxIndexLines,
          maxIndexBytes,
          zombieExists,
        );
        zombieReminders.push(...det.zombieReminders);
        candidateByPath.set(file.relPath, {
          content: det.content,
          prunedLines: det.prunedLines,
          duplicatesMerged: det.duplicatesMerged,
          contradictionsPruned: det.contradictionsPruned,
          stalePruned: det.stalePruned,
          datesNormalized: det.datesNormalized,
          deadRefsPruned: det.deadRefsPruned,
        });
      }
    }
    phases.push({
      phase: 'consolidation',
      durationMs: Date.now() - p3Start,
      summary: `mode=${mode}, candidates=${candidateByPath.size}`,
    });

    const p4Start = Date.now();
    let duplicatesMerged = 0;
    let contradictionsPruned = 0;
    let stalePruned = 0;
    let indexTrimmedLines = 0;
    let datesNormalized = 0;
    let deadRefsPruned = 0;
    let conflictsSkipped = 0;
    const filesTouched: string[] = [];
    const oversizedTopicsSplit: string[] = [];
    const snapshotFiles: AutoDreamFileSnapshot[] = [];

    for (const file of files) {
      const candidate = candidateByPath.get(file.relPath);
      const protectedHashes = protectedByPath.get(file.relPath)?.hashes ?? new Set<string>();
      const workingContent = candidate?.content ?? file.content;
      const postConsolidated = consolidateDocumentContent(
        { ...file, content: workingContent },
        protectedHashes,
        now,
        maxIndexLines,
        maxIndexBytes,
      );
      const finalContent = postConsolidated.content;
      const combinedPruned = [...(candidate?.prunedLines ?? []), ...postConsolidated.prunedLines];

      if (file.relPath !== 'MEMORY.md' && Buffer.byteLength(finalContent, 'utf8') > maxTopicBytes) {
        try {
          const splitResult = splitOversizedMemoryTopic(deps, {
            scope: options.scope,
            relPath: file.relPath,
            content: finalContent,
            maxBytes: maxTopicBytes,
            now,
            actor: 'coordinator',
            expectedBaseVersion: file.sha256,
          });
          if (splitResult.split) {
            oversizedTopicsSplit.push(file.relPath);
            filesTouched.push(file.relPath, ...splitResult.archivePaths);
            snapshotFiles.push({
              relPath: file.relPath,
              beforeSha256: file.sha256,
              afterSha256: splitResult.activeVersion,
            });
            for (const arch of splitResult.archiveVersions) {
              snapshotFiles.push({
                relPath: arch.relPath,
                beforeSha256: null,
                afterSha256: arch.sha256,
              });
            }
          }
          if (combinedPruned.length > 0) {
            appendMemoryRemovedEntries(
              deps,
              options.scope,
              file.relPath,
              combinedPruned.join('\n'),
              now,
            );
          }
          duplicatesMerged +=
            (candidate?.duplicatesMerged ?? 0) + postConsolidated.duplicatesMerged;
          contradictionsPruned +=
            (candidate?.contradictionsPruned ?? 0) + postConsolidated.contradictionsPruned;
          stalePruned += (candidate?.stalePruned ?? 0) + postConsolidated.stalePruned;
          datesNormalized += candidate?.datesNormalized ?? 0;
          deadRefsPruned += candidate?.deadRefsPruned ?? 0;
        } catch (error) {
          if (error instanceof HttpError && error.status === 409) {
            conflictsSkipped += 1;
            continue;
          }
          throw error;
        }
        continue;
      }

      if (finalContent === file.content) continue;
      try {
        const written = writeMemoryDocumentAtomic(deps, {
          scope: options.scope,
          relPath: file.relPath,
          content: finalContent,
          expectedBaseVersion: file.sha256,
          actor: 'coordinator',
        });
        if (combinedPruned.length > 0) {
          appendMemoryRemovedEntries(
            deps,
            options.scope,
            file.relPath,
            combinedPruned.join('\n'),
            now,
          );
        }
        snapshotFiles.push({
          relPath: file.relPath,
          beforeSha256: file.sha256,
          afterSha256: written.document.sha256,
        });
        duplicatesMerged += (candidate?.duplicatesMerged ?? 0) + postConsolidated.duplicatesMerged;
        contradictionsPruned +=
          (candidate?.contradictionsPruned ?? 0) + postConsolidated.contradictionsPruned;
        stalePruned += (candidate?.stalePruned ?? 0) + postConsolidated.stalePruned;
        indexTrimmedLines += postConsolidated.indexTrimmedLines;
        datesNormalized += candidate?.datesNormalized ?? 0;
        deadRefsPruned += candidate?.deadRefsPruned ?? 0;
        filesTouched.push(file.relPath);
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) {
          conflictsSkipped += 1;
          continue;
        }
        throw error;
      }
    }

    const snapshotRecord =
      snapshotFiles.length > 0
        ? recordAutoDreamSnapshot(scopeRoot, {
            createdAt: now,
            mode,
            ...(modelUsed !== undefined ? { modelUsed } : {}),
            files: snapshotFiles,
          })
        : null;

    purgeExpiredRemovedMemorySync(deps, { scope: options.scope, now });
    writeAutoDreamState(scopeRoot, {
      version: 1,
      lastConsolidatedAt: now,
      lastSessionCreatedAt: sessions.latestAt ?? state.lastSessionCreatedAt,
      totalRuns: state.totalRuns + 1,
    });
    phases.push({
      phase: 'prune_and_index',
      durationMs: Date.now() - p4Start,
      summary: `touched=${filesTouched.length}, trimmed=${indexTrimmedLines}, split=${oversizedTopicsSplit.length}`,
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
      mode,
      ...(modelUsed !== undefined ? { modelUsed } : {}),
      fallbackUsed,
      ...(fallbackReason !== undefined ? { fallbackReason } : {}),
      datesNormalized,
      deadRefsPruned,
      zombieReminders,
      oversizedTopicsSplit,
      snapshotId: snapshotRecord?.id ?? null,
      phases,
    };
  });

  if (!locked.acquired) {
    return emptySkippedAsyncResult(options.scope, 'locked', 0);
  }
  return locked.value;
}

export interface AutoDreamResolvedRunner {
  readonly model?: AutoDreamModelHint;
  readonly consolidationRunner?: AutoDreamConsolidationRunner;
}

export async function maybeRunAutoDreamForTeamAsync(options: {
  readonly db: Db;
  readonly dataDir: string;
  readonly teamId: string;
  readonly now?: number;
  readonly minIntervalMs?: number;
  readonly minNewSessions?: number;
  readonly resolveRunner?: (scope: MemoryScope) => AutoDreamResolvedRunner | null;
  readonly workspaceRootForScope?: (scope: MemoryScope) => string | undefined;
  readonly fileExists?: (refPath: string) => boolean;
}): Promise<AutoDreamAsyncResult[]> {
  const targets = resolveTeamMemoryScopes(options.dataDir, options.teamId);
  const results: AutoDreamAsyncResult[] = [];
  for (const scope of targets) {
    let resolved: AutoDreamResolvedRunner | null = null;
    if (options.resolveRunner !== undefined) {
      try {
        resolved = options.resolveRunner(scope);
      } catch {
        resolved = null;
      }
    }
    const workspaceRoot = options.workspaceRootForScope?.(scope);
    results.push(
      await maybeRunAutoDreamAsync(
        { db: options.db, dataDir: options.dataDir },
        {
          scope,
          ...(options.now !== undefined ? { now: options.now } : {}),
          ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}),
          ...(options.minNewSessions !== undefined
            ? { minNewSessions: options.minNewSessions }
            : {}),
          ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
          ...(options.fileExists !== undefined ? { fileExists: options.fileExists } : {}),
          ...(resolved?.model !== undefined ? { model: resolved.model } : {}),
          ...(resolved?.consolidationRunner !== undefined
            ? { consolidationRunner: resolved.consolidationRunner }
            : {}),
        },
      ),
    );
  }
  return results;
}

export function createAutoDreamBackgroundTick(
  run: () => Promise<unknown>,
  onError: (error: unknown) => void,
): () => Promise<boolean> {
  let inFlight = false;
  return async () => {
    if (inFlight) return false;
    inFlight = true;
    try {
      await run();
      return true;
    } catch (error: unknown) {
      onError(error);
      return true;
    } finally {
      inFlight = false;
    }
  };
}
