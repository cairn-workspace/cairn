import { createHash } from 'node:crypto';
import { WORKSPACE_MARKERS } from '@cairn/shared';
import {
  type AutoDreamZombieReminder,
  extractZombieReferences,
  type MemoryZombieReference,
  normalizeRelativeDates,
} from './memory-autodream-semantic.js';
import type { AutoDreamAsyncResult, AutoDreamSkippedReason } from './memory-autodream-state.js';
import { type MemoryDiskFile, type MemoryScope, splitMemoryLines } from './memory-file-layout.js';

const STALE_MARKER_RE = /\[(?:deprecated|stale|superseded)\]|(?:已废弃|已过时|不再使用)/i;
const STRIKETHROUGH_BULLET_RE = /^\s*[-*]\s*~~.+~~\s*$/;
const EXPIRES_DATE_RE = /(?:\bexpires\s*:\s*|\buntil\s+)(\d{4})-(\d{2})-(\d{2})\b/i;
const KEY_VALUE_BULLET_RE = /^\s*[-*]\s+([^:=：]{2,64}?)\s*(?::|：|=|->)\s*(.+)$/;
const BULLET_PREFIX_RE = /^\s*[-*]\s+/;
const TRAILING_PUNCT_RE = /[.。;；]+$/;

export function lineHash(line: string): string {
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

export function isStructuralLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('<!--');
}

export interface ConsolidatedDocument {
  content: string;
  duplicatesMerged: number;
  contradictionsPruned: number;
  stalePruned: number;
  indexTrimmedLines: number;
  prunedLines: string[];
}

export function consolidateDocumentContent(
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
  if (doc.relPath === WORKSPACE_MARKERS.memoryIndex) {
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

export function consolidateDocumentSemanticDeterministic(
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

export function emptySkippedAsyncResult(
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
