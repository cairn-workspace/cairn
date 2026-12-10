import { resolve } from 'node:path';
import type { Db } from '../db/client.js';
import { HttpError } from '../lib/errors.js';
import { nowMs } from '../lib/ids.js';
import {
  type AtomicMemoryWriteResult,
  deleteMemoryDocumentLayout,
  listMemoryVersions,
  MEMORY_TRAILING_LINE_BREAK_RE,
  type MemoryScope,
  memoryScopeRoot,
  memorySnapshotContent,
  memoryTombstoneVersion,
  readMemoryDocument,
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

const fileMutexes = new Map<string, Promise<void>>();

/**
 * Serialize async read-modify-write operations on the same memory file path (eta#1257).
 */
async function withMemoryFileMutex<T>(fileKey: string, fn: () => Promise<T> | T): Promise<T> {
  const key = resolve(fileKey);
  const prev = fileMutexes.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const tail = prev.then(() => gate);
  fileMutexes.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fileMutexes.get(key) === tail) {
      fileMutexes.delete(key);
    }
  }
}

function memoryFileMutexKey(dataDir: string, scope: MemoryScope, relPath: string): string {
  return resolve(memoryScopeRoot(dataDir, scope), relPath);
}

/**
 * Replace or append a single `## <heading>` Markdown section while preserving all
 * other hand-written Markdown sections and preamble verbatim (eta#1257).
 */
export function upsertMarkdownSection(
  existingContent: string,
  heading: string,
  body: string,
): string {
  const cleanHeading = heading.replace(/^#+\s*/, '').trim();
  const sectionHeader = `## ${cleanHeading}`;
  const normalizedBody = body.replace(MEMORY_TRAILING_LINE_BREAK_RE, '');
  const replacementBlock =
    normalizedBody === '' ? sectionHeader : `${sectionHeader}\n${normalizedBody}`;

  if (existingContent.trim() === '') {
    return `${replacementBlock}\n`;
  }

  const lines = existingContent.split(/\r?\n/);
  const headingLineRe = /^##\s+(.*)$/;
  let startIdx = -1;
  let endIdx = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const match = headingLineRe.exec(lines[i] ?? '');
    if (!match) continue;
    if (startIdx === -1) {
      if ((match[1] ?? '').trim() === cleanHeading) {
        startIdx = i;
      }
    } else {
      endIdx = i;
      break;
    }
  }

  if (startIdx === -1) {
    const prefix = existingContent.replace(MEMORY_TRAILING_LINE_BREAK_RE, '');
    return `${prefix}\n\n${replacementBlock}\n`;
  }

  const before = lines.slice(0, startIdx);
  const after = lines.slice(endIdx);
  const joined = [...before, replacementBlock, ...(after.length > 0 ? ['', ...after] : [])]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(MEMORY_TRAILING_LINE_BREAK_RE, '');
  return `${joined}\n`;
}

export async function updateMemorySectionAtomic(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    heading: string;
    body: string;
  } & MemoryWriteActor,
): Promise<AtomicMemoryWriteResult> {
  return withMemoryFileMutex(memoryFileMutexKey(deps.dataDir, input.scope, input.relPath), () => {
    const current = readMemoryDocument(deps.dataDir, input.scope, input.relPath);
    const nextContent = upsertMarkdownSection(current?.content ?? '', input.heading, input.body);
    return writeMemoryDocumentAtomic(deps, {
      scope: input.scope,
      relPath: input.relPath,
      content: nextContent,
      ...(current !== null ? { expectedBaseVersion: current.sha256 } : { createOnly: true }),
      ...(input.actor !== undefined ? { actor: input.actor } : {}),
      ...(input.protectOwnerRule !== undefined ? { protectOwnerRule: input.protectOwnerRule } : {}),
    });
  });
}

function ownerWritten(actor: MemoryWriteActor): boolean {
  return (
    actor.protectOwnerRule === true || actor.actor === 'owner' || actor.actor === 'memory-edit'
  );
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
    ...(input.protectOwnerRule !== undefined ? { protectOwnerRule: input.protectOwnerRule } : {}),
  }).document;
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

async function appendToRemovedTrash(
  deps: MemoryFileDeps,
  scope: MemoryScope,
  relPath: string,
  body: string,
  now: number,
): Promise<void> {
  if (body.trim() === '') return;
  await withMemoryFileMutex(memoryFileMutexKey(deps.dataDir, scope, MEMORY_REMOVED_FILE), () => {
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
  });
}

/**
 * Soft-delete a memory document by moving its content into 30-day `_removed.md` trash
 * and removing the live file + FTS5 entry (eta#783).
 */
export async function softDeleteMemoryDocument(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    expectedBaseVersion?: string;
    now?: number;
  } & MemoryWriteActor,
): Promise<{ before: NonNullable<AtomicMemoryWriteResult['before']>; tombstoneVersion: string }> {
  const now = input.now ?? nowMs();
  return withMemoryFileMutex(
    memoryFileMutexKey(deps.dataDir, input.scope, input.relPath),
    async () => {
      const result = deleteMemoryDocument(deps, input);
      await appendToRemovedTrash(deps, input.scope, input.relPath, result.before.content, now);
      return result;
    },
  );
}

/**
 * Purge `_removed.md` entries older than retentionMs (default 30 days).
 */
export async function purgeExpiredRemovedMemory(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    now?: number;
    retentionMs?: number;
  },
): Promise<number> {
  const now = input.now ?? nowMs();
  const retentionMs = input.retentionMs ?? MEMORY_REMOVED_RETENTION_MS;
  return withMemoryFileMutex(
    memoryFileMutexKey(deps.dataDir, input.scope, MEMORY_REMOVED_FILE),
    () => {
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
    },
  );
}

/**
 * Deterministic non-LLM size rotation: when a Markdown memory file exceeds `maxBytes`,
 * trim oldest leading lines into `_removed.md` (30d soft-delete trash) while keeping
 * the newest `keepBytes` in the live file and re-syncing FTS5.
 */
export async function rotateMemoryFileIfNeeded(
  deps: MemoryFileDeps,
  input: {
    scope: MemoryScope;
    relPath: string;
    maxBytes: number;
    keepBytes?: number;
    now?: number;
  },
): Promise<{ rotated: boolean; trimmedBytes: number }> {
  const keepBytes = input.keepBytes ?? Math.floor(input.maxBytes * 0.6);
  const now = input.now ?? nowMs();
  return withMemoryFileMutex(
    memoryFileMutexKey(deps.dataDir, input.scope, input.relPath),
    async () => {
      const current = readMemoryDocument(deps.dataDir, input.scope, input.relPath);
      if (current === null) return { rotated: false, trimmedBytes: 0 };
      const totalBytes = Buffer.byteLength(current.content, 'utf8');
      if (totalBytes <= input.maxBytes) return { rotated: false, trimmedBytes: 0 };

      const lines = current.content.split(/\r?\n/);
      let cutIndex = 0;
      let remainingBytes = totalBytes;
      while (cutIndex < lines.length - 1 && remainingBytes > keepBytes) {
        const lineBytes = Buffer.byteLength(`${lines[cutIndex] ?? ''}\n`, 'utf8');
        remainingBytes -= lineBytes;
        cutIndex += 1;
      }
      if (cutIndex === 0) return { rotated: false, trimmedBytes: 0 };

      const trimmedContent = lines.slice(0, cutIndex).join('\n').trim();
      const keptContent = `${lines.slice(cutIndex).join('\n').replace(MEMORY_TRAILING_LINE_BREAK_RE, '')}\n`;
      await appendToRemovedTrash(deps, input.scope, input.relPath, trimmedContent, now);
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
    },
  );
}
