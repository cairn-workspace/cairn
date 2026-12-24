import type { Db } from '../../db/client.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  type AtomicMemoryWriteResult,
  copyProtectedLines,
  deleteMemoryDocumentLayout,
  listMemoryVersions,
  MEMORY_INDEX_MAX_BYTES,
  MEMORY_INDEX_MAX_LINES,
  MEMORY_TRAILING_LINE_BREAK_RE,
  type MemoryScope,
  memoryLineHash,
  memoryScopeRoot,
  memorySnapshotContent,
  memoryTombstoneVersion,
  protectedMemoryLineHashes,
  readMemoryDocument,
  splitMemoryLines,
  updateMemoryProtection,
  writeMemoryDocumentAtomicLayout,
} from './memory-file-layout.js';
import { removeMemoryFileFromFts, syncMemoryFile } from './memory-index.js';

export * from './memory-file-layout.js';
export { rebuildMemoryIndex, reconcileMemoryFts, searchMemoryFts } from './memory-index.js';

export interface MemoryFileDeps {
  db: Db;
  dataDir: string;
}

export interface MemoryWriteActor {
  actor?: 'coordinator' | 'worker' | 'owner' | 'memory-edit' | 'migration';
  protectOwnerRule?: boolean;
}

function ownerWritten(actor: MemoryWriteActor): boolean {
  return (
    actor.protectOwnerRule === true ||
    (actor.protectOwnerRule !== false && (actor.actor === 'owner' || actor.actor === 'memory-edit'))
  );
}

function enforcesProtectedLines(actor: MemoryWriteActor): boolean {
  return actor.actor !== 'migration' && !ownerWritten(actor);
}

export function writeMemoryDocumentAtomic(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    content: string;
    expectedBaseVersion?: string;
    createOnly?: boolean;
  } & MemoryWriteActor,
): AtomicMemoryWriteResult {
  const result = writeMemoryDocumentAtomicLayout(
    deps.dataDir,
    input.scope,
    input.relPath,
    input.content,
    {
      ...(input.expectedBaseVersion !== undefined
        ? { expectedBaseVersion: input.expectedBaseVersion }
        : {}),
      ...(input.createOnly !== undefined ? { createOnly: input.createOnly } : {}),
      enforceProtectedLines: enforcesProtectedLines(input),
    },
  );
  updateMemoryProtection(
    memoryScopeRoot(deps.dataDir, input.scope),
    result.document.relPath,
    result.before?.content ?? null,
    result.document.content,
    ownerWritten(input),
  );
  syncMemoryFile(deps.db, result.document);
  return result;
}

export function replaceMemoryDocument(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    content: string;
    expectedBaseVersion?: string;
  } & MemoryWriteActor,
) {
  return writeMemoryDocumentAtomic(deps, input).document;
}

export function renameMemoryDocument(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    fromRelPath: string;
    toRelPath: string;
    expectedBaseVersion?: string;
  } & MemoryWriteActor,
) {
  const current = readMemoryDocument(deps.dataDir, input.scope, input.fromRelPath);
  if (current === null) throw new HttpError(404, `memory file ${input.fromRelPath}`);
  if (input.expectedBaseVersion !== undefined && current.sha256 !== input.expectedBaseVersion) {
    throw new HttpError(
      409,
      `stale memory base for ${input.fromRelPath}; current ${current.sha256}`,
    );
  }
  if (readMemoryDocument(deps.dataDir, input.scope, input.toRelPath) !== null) {
    throw new HttpError(409, `memory file ${input.toRelPath} already exists`);
  }
  const written = writeMemoryDocumentAtomic(deps, {
    scope: input.scope,
    relPath: input.toRelPath,
    content: current.content,
    createOnly: true,
    actor: input.actor,
    protectOwnerRule: false,
  }).document;
  copyProtectedLines(
    memoryScopeRoot(deps.dataDir, input.scope),
    input.fromRelPath,
    input.toRelPath,
    splitMemoryLines(current.content),
  );
  deleteMemoryDocument(deps, {
    scope: input.scope,
    relPath: input.fromRelPath,
    expectedBaseVersion: current.sha256,
  });
  return written;
}

export function deleteMemoryDocument(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    expectedBaseVersion?: string;
  } & MemoryWriteActor,
): { before: NonNullable<AtomicMemoryWriteResult['before']>; tombstoneVersion: string } {
  const result = deleteMemoryDocumentLayout(deps.dataDir, input.scope, input.relPath, {
    ...(input.expectedBaseVersion !== undefined
      ? { expectedBaseVersion: input.expectedBaseVersion }
      : {}),
  });
  updateMemoryProtection(
    memoryScopeRoot(deps.dataDir, input.scope),
    input.relPath,
    result.before.content,
    null,
    false,
  );
  removeMemoryFileFromFts(deps.db, input.scope, input.relPath);
  return result;
}

export function appendMemoryJournal(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    month: string;
    entry: string;
  } & MemoryWriteActor,
): AtomicMemoryWriteResult {
  if (!/^\d{4}-\d{2}$/.test(input.month))
    throw new HttpError(400, `invalid journal month ${input.month}`);
  const relPath = `journal/${input.month}.md`;
  const current = readMemoryDocument(deps.dataDir, input.scope, relPath);
  const prefix =
    current === null || current.content === ''
      ? ''
      : `${current.content.replace(MEMORY_TRAILING_LINE_BREAK_RE, '')}\n\n`;
  return writeMemoryDocumentAtomic(deps, {
    scope: input.scope,
    relPath,
    content: `${prefix}${input.entry.replace(MEMORY_TRAILING_LINE_BREAK_RE, '')}\n`,
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
    ...(input.protectOwnerRule !== undefined ? { protectOwnerRule: input.protectOwnerRule } : {}),
  });
}

export function restoreMemorySnapshot(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    sha256: string;
    baseVersion: string;
  } & MemoryWriteActor,
): AtomicMemoryWriteResult {
  const live = readMemoryDocument(deps.dataDir, input.scope, input.relPath);
  const current = live?.sha256 ?? memoryTombstoneVersion(deps.dataDir, input.scope, input.relPath);
  if (current !== input.baseVersion) {
    throw new HttpError(
      409,
      `stale memory base for ${input.relPath}; current ${current ?? 'missing'}`,
    );
  }
  const content = memorySnapshotContent(deps.dataDir, input.scope, input.relPath, input.sha256);
  if (content === null) throw new HttpError(404, `retained memory version ${input.sha256}`);
  return writeMemoryDocumentAtomic(deps, {
    scope: input.scope,
    relPath: input.relPath,
    content,
    ...(live !== null ? { expectedBaseVersion: live.sha256 } : { createOnly: true }),
    ...(input.actor !== undefined ? { actor: input.actor } : {}),
    ...(input.protectOwnerRule !== undefined ? { protectOwnerRule: input.protectOwnerRule } : {}),
  });
}

export function memoryVersions(
  deps: MemoryFileDeps,
  scope: MemoryScope,
  relPath: string,
): ReturnType<typeof listMemoryVersions> {
  return listMemoryVersions(deps.dataDir, scope, relPath);
}

export const MEMORY_REMOVED_FILE = '_removed.md';
export const MEMORY_REMOVED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
export { MEMORY_INDEX_MAX_BYTES, MEMORY_INDEX_MAX_LINES };

const REMOVED_MARKER_RE = /^<!-- cairn-removed: (\d+) ([^\s>]+) -->$/;

interface RemovedEntry {
  removedAt: number;
  relPath: string;
  body: string;
}

function parseRemovedEntries(content: string): RemovedEntry[] {
  if (content.trim() === '') return [];
  const lines = content.split(/\r?\n/);
  const entries: RemovedEntry[] = [];
  let current: { removedAt: number; relPath: string; lines: string[] } | null = null;
  for (const line of lines) {
    const m = REMOVED_MARKER_RE.exec(line);
    if (m) {
      if (current !== null) {
        entries.push({
          removedAt: current.removedAt,
          relPath: current.relPath,
          body: current.lines.join('\n').trim(),
        });
      }
      current = {
        removedAt: Number(m[1]),
        relPath: m[2] ?? '',
        lines: [],
      };
    } else if (current !== null) {
      current.lines.push(line);
    }
  }
  if (current !== null) {
    entries.push({
      removedAt: current.removedAt,
      relPath: current.relPath,
      body: current.lines.join('\n').trim(),
    });
  }
  return entries;
}

function formatRemovedEntries(entries: readonly RemovedEntry[]): string {
  if (entries.length === 0) return '';
  return `${entries
    .map((entry) => `<!-- cairn-removed: ${entry.removedAt} ${entry.relPath} -->\n${entry.body}`)
    .join('\n\n')}\n`;
}

export function appendMemoryRemovedEntries(
  deps: MemoryFileDeps,
  scope: MemoryScope,
  relPath: string,
  body: string,
  now: number = nowMs(),
): void {
  appendToRemovedTrash(deps, scope, relPath, body, now);
}

function appendToRemovedTrash(
  deps: MemoryFileDeps,
  scope: MemoryScope,
  relPath: string,
  body: string,
  now: number,
): void {
  if (body.trim() === '') return;
  const current = readMemoryDocument(deps.dataDir, scope, MEMORY_REMOVED_FILE);
  const entries = parseRemovedEntries(current?.content ?? '');
  entries.push({ removedAt: now, relPath, body: body.trim() });
  writeMemoryDocumentAtomicLayout(
    deps.dataDir,
    scope,
    MEMORY_REMOVED_FILE,
    formatRemovedEntries(entries),
    {
      ...(current !== null ? { expectedBaseVersion: current.sha256 } : { createOnly: true }),
    },
  );
}

/**
 * Soft-delete a memory document by moving its content into 30-day `_removed.md` trash
 * and removing the live file + FTS5 entry (eta#783).
 */
export function softDeleteMemoryDocumentSync(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    expectedBaseVersion?: string;
    now?: number;
  } & MemoryWriteActor,
): { before: NonNullable<AtomicMemoryWriteResult['before']>; tombstoneVersion: string } {
  const now = input.now ?? nowMs();
  const result = deleteMemoryDocument(deps, input);
  appendToRemovedTrash(deps, input.scope, input.relPath, result.before.content, now);
  return result;
}

export async function softDeleteMemoryDocument(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    expectedBaseVersion?: string;
    now?: number;
  } & MemoryWriteActor,
): Promise<{ before: NonNullable<AtomicMemoryWriteResult['before']>; tombstoneVersion: string }> {
  return softDeleteMemoryDocumentSync(deps, input);
}

/**
 * Purge `_removed.md` entries older than retentionMs (default 30 days).
 */
export function purgeExpiredRemovedMemorySync(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    now?: number;
    retentionMs?: number;
  },
): number {
  const now = input.now ?? nowMs();
  const retentionMs = input.retentionMs ?? MEMORY_REMOVED_RETENTION_MS;
  const current = readMemoryDocument(deps.dataDir, input.scope, MEMORY_REMOVED_FILE);
  if (current === null) return 0;
  const entries = parseRemovedEntries(current.content);
  const kept = entries.filter((entry) => now - entry.removedAt < retentionMs);
  const purged = entries.length - kept.length;
  if (purged === 0) return 0;
  if (kept.length === 0) {
    deleteMemoryDocumentLayout(deps.dataDir, input.scope, MEMORY_REMOVED_FILE, {
      expectedBaseVersion: current.sha256,
    });
  } else {
    writeMemoryDocumentAtomicLayout(
      deps.dataDir,
      input.scope,
      MEMORY_REMOVED_FILE,
      formatRemovedEntries(kept),
      { expectedBaseVersion: current.sha256 },
    );
  }
  return purged;
}

export async function purgeExpiredRemovedMemory(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    now?: number;
    retentionMs?: number;
  },
): Promise<number> {
  return purgeExpiredRemovedMemorySync(deps, input);
}

/**
 * Deterministic non-LLM size rotation: when a Markdown memory file exceeds `maxBytes`,
 * trim oldest leading lines into `_removed.md` (30d soft-delete trash) while keeping
 * the newest `keepBytes` in the live file and re-syncing FTS5.
 */
export function rotateMemoryFileIfNeededSync(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    maxBytes: number;
    keepBytes?: number;
    maxLines?: number;
    keepLines?: number;
    now?: number;
  },
): { rotated: boolean; trimmedBytes: number } {
  const keepBytes = input.keepBytes ?? Math.floor(input.maxBytes * 0.6);
  const keepLines =
    input.keepLines ??
    (input.maxLines !== undefined ? Math.max(1, Math.floor(input.maxLines * 0.75)) : undefined);
  const now = input.now ?? nowMs();
  const current = readMemoryDocument(deps.dataDir, input.scope, input.relPath);
  if (current === null) return { rotated: false, trimmedBytes: 0 };
  const rawLines = current.content.split(/\r?\n/);
  const lines =
    rawLines.length > 1 && rawLines[rawLines.length - 1] === '' ? rawLines.slice(0, -1) : rawLines;
  const totalBytes = Buffer.byteLength(current.content, 'utf8');
  const overBytes = totalBytes > input.maxBytes;
  const overLines = input.maxLines !== undefined && lines.length > input.maxLines;
  if (!overBytes && !overLines) return { rotated: false, trimmedBytes: 0 };

  const protectedHashes = protectedMemoryLineHashes(
    memoryScopeRoot(deps.dataDir, input.scope),
    input.relPath,
  );
  const trimmedLines: string[] = [];
  const keptLines: string[] = [];
  let remainingBytes = totalBytes;
  let remainingLines = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const lineBytes = Buffer.byteLength(`${line}\n`, 'utf8');
    const needsTrim =
      remainingBytes > keepBytes || (keepLines !== undefined && remainingLines > keepLines);
    const isProtected = protectedHashes.has(memoryLineHash(line));
    if (i < lines.length - 1 && needsTrim && !isProtected) {
      trimmedLines.push(line);
      remainingBytes -= lineBytes;
      remainingLines -= 1;
    } else {
      keptLines.push(line);
    }
  }
  if (trimmedLines.length === 0) return { rotated: false, trimmedBytes: 0 };

  const trimmedContent = trimmedLines.join('\n').trim();
  const keptContent = `${keptLines.join('\n').replace(MEMORY_TRAILING_LINE_BREAK_RE, '')}\n`;
  appendToRemovedTrash(deps, input.scope, input.relPath, trimmedContent, now);
  writeMemoryDocumentAtomic(deps, {
    scope: input.scope,
    relPath: input.relPath,
    content: keptContent,
    expectedBaseVersion: current.sha256,
    actor: 'migration',
  });
  return {
    rotated: true,
    trimmedBytes: totalBytes - Buffer.byteLength(keptContent, 'utf8'),
  };
}

export async function rotateMemoryFileIfNeeded(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    maxBytes: number;
    keepBytes?: number;
    maxLines?: number;
    keepLines?: number;
    now?: number;
  },
): Promise<{ rotated: boolean; trimmedBytes: number }> {
  return rotateMemoryFileIfNeededSync(deps, input);
}
