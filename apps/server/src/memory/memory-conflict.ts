import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ISSUE_FENCE_OPEN, MAIL_FENCE_OPEN, type WorkerStaleMemoryHint } from '@cairn/shared';
import {
  BULLET_PREFIX_RE,
  isStaleMemoryLine,
  listMemoryScope,
  type MemoryScope,
  memoryLineHash,
  memoryScopeRoot,
  protectedMemoryLineHashes,
  splitMemoryLines,
  TRAILING_PUNCT_RE,
} from './memory-file-layout.js';
import { type MemoryFileDeps, writeMemoryDocumentAtomic } from './memory-files.js';

const LEADING_BULLET_RE = /^\s*[-*]\s+/;
const TEMPORAL_ATOM =
  '(?:\\d{4}[-/.]\\d{1,2}[-/.]\\d{1,2}(?:[T\\s]\\d{1,2}:\\d{2}(?::\\d{2})?(?:Z|[+-]\\d{2}:?\\d{2}|\\s*(?:UTC|GMT|CST))?)?|\\d{4}年\\d{1,2}月(?:\\d{1,2}[日号])?|\\d{1,2}月\\d{1,2}[日号]|\\d{4}[-/.]\\d{1,2}|\\d{1,2}[-/]\\d{1,2}|\\d{4}[-\\s]?Q[1-4])';
const LEADING_TEMPORAL_PREFIX_RE = new RegExp(
  `^(?:(?:\\*\\*${TEMPORAL_ATOM}\\*\\*|\\[${TEMPORAL_ATOM}\\]|\\(${TEMPORAL_ATOM}\\)|【${TEMPORAL_ATOM}】|（${TEMPORAL_ATOM}）)(?:\\s*[:：—–\\-|]?\\s*)|${TEMPORAL_ATOM}(?:\\s*(?:[:：—–\\-|]|\\s)\\s*))`,
  'i',
);
const TEMPORAL_OR_NUMERIC_KEY_RE = new RegExp(
  `^(?:${TEMPORAL_ATOM}|\\d{8}|\\d{1,2}:\\d{2}(?::\\d{2})?|\\d+(?:[.,]\\d+)?)$`,
  'i',
);
const SUBJECT_BODY_RE = /^(?:\*\*)?([^:=：*]{2,64}?)(?:\*\*)?\s*(?::(?!\/\/|\d)|：|=|->)\s*(.+)$/;
const REPO_PATH_RE =
  /^(?:apps|packages|scripts|docs|memory|src)\/[A-Za-z0-9._/-]+(?:\.[A-Za-z0-9]{1,10})?(?::\d+(?::\d+)?)?$/;

export interface SupersededMemoryLine {
  readonly subject: string;
  readonly previousLine: string;
  readonly invalidatedLine: string;
  readonly invalidatedAt: string;
  readonly replacedBy: string;
}

export interface ProtectedMemoryConflict {
  readonly subject: string;
  readonly existingLine: string;
  readonly incomingLine: string;
}

export interface PreWriteConflictResolution {
  readonly content: string;
  readonly superseded: SupersededMemoryLine[];
  readonly protectedConflicts: ProtectedMemoryConflict[];
}

export interface AppliedStaleMemoryPatch {
  readonly relPath: string;
  readonly previousLine: string;
  readonly replacementLine: string;
  readonly invalidatedAt: string;
  readonly replacedBy: string;
}

export interface ReconcileStaleMemoryHintsResult {
  readonly applied: AppliedStaleMemoryPatch[];
  readonly skippedProtected: Array<{
    relPath: string;
    existingLine: string;
    hint: WorkerStaleMemoryHint;
  }>;
  readonly unverified: Array<{ hint: WorkerStaleMemoryHint; reason: string }>;
  readonly unmatched: WorkerStaleMemoryHint[];
}

function shortLineHash(line: string): string {
  const normalized = line.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
}

function formatDateUtc(timestampMs: number): string {
  const d = new Date(timestampMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeText(value: string): string {
  return value
    .replace(BULLET_PREFIX_RE, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
    .replace(TRAILING_PUNCT_RE, '');
}

function isStructuralOrSuperseded(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('<!--')) return true;
  return isStaleMemoryLine(line);
}

function stripLeadingTemporalPrefix(body: string): string {
  return body.replace(LEADING_TEMPORAL_PREFIX_RE, '').trim();
}

function isTemporalOrNumericKey(key: string): boolean {
  return TEMPORAL_OR_NUMERIC_KEY_RE.test(key);
}

export function extractMemorySubjectKey(line: string): string | null {
  if (isStructuralOrSuperseded(line)) return null;
  if (!LEADING_BULLET_RE.test(line)) return null;
  const body = stripLeadingTemporalPrefix(line.replace(LEADING_BULLET_RE, ''));
  const match = SUBJECT_BODY_RE.exec(body);
  if (match === null) return null;
  const rawKey = (match[1] ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  if (rawKey.length < 2 || isTemporalOrNumericKey(rawKey)) return null;
  return rawKey;
}

function formatSupersededLine(line: string, invalidatedAt: string, replacedBy: string): string {
  const body = line.replace(BULLET_PREFIX_RE, '').trim();
  return `- ~~${body}~~ [superseded] (invalidated ${invalidatedAt}, replaced by: ${replacedBy})`;
}

export function resolvePreWriteConflicts(options: {
  existingContent: string;
  incomingText: string;
  relPath: string;
  protectedHashes: ReadonlySet<string>;
  now?: number;
}): PreWriteConflictResolution {
  const now = options.now ?? Date.now();
  const invalidatedAt = formatDateUtc(now);
  const incomingLines = splitMemoryLines(options.incomingText).filter((l) => l.trim() !== '');
  const incomingBySubject = new Map<string, { line: string; normalized: string; ref: string }>();
  for (const line of incomingLines) {
    const subject = extractMemorySubjectKey(line);
    if (subject === null) continue;
    incomingBySubject.set(subject, {
      line,
      normalized: normalizeText(line),
      ref: `${options.relPath}#${shortLineHash(line)}`,
    });
  }
  if (incomingBySubject.size === 0 || options.existingContent === '') {
    return { content: options.existingContent, superseded: [], protectedConflicts: [] };
  }

  const existingLines = splitMemoryLines(options.existingContent);
  const trailingEmpty = existingLines.length > 0 && existingLines[existingLines.length - 1] === '';
  if (trailingEmpty) existingLines.pop();

  const superseded: SupersededMemoryLine[] = [];
  const protectedConflicts: ProtectedMemoryConflict[] = [];
  const updatedLines: string[] = [];

  for (const line of existingLines) {
    const subject = extractMemorySubjectKey(line);
    const incoming = subject !== null ? incomingBySubject.get(subject) : undefined;
    if (subject !== null && incoming !== undefined && normalizeText(line) !== incoming.normalized) {
      if (options.protectedHashes.has(memoryLineHash(line))) {
        protectedConflicts.push({ subject, existingLine: line, incomingLine: incoming.line });
        updatedLines.push(line);
        continue;
      }
      const invalidatedLine = formatSupersededLine(line, invalidatedAt, incoming.ref);
      superseded.push({
        subject,
        previousLine: line,
        invalidatedLine,
        invalidatedAt,
        replacedBy: incoming.ref,
      });
      updatedLines.push(invalidatedLine);
      continue;
    }
    updatedLines.push(line);
  }

  const content =
    updatedLines.length === 0 ? '' : `${updatedLines.join('\n')}${trailingEmpty ? '\n' : ''}`;
  return { content, superseded, protectedConflicts };
}

function containsThirdPartyFence(hint: WorkerStaleMemoryHint): boolean {
  const combined = `${hint.claim}\n${hint.actual}\n${hint.topic ?? ''}\n${hint.evidence ?? ''}`;
  return combined.includes(ISSUE_FENCE_OPEN) || combined.includes(MAIL_FENCE_OPEN);
}

function verifyEvidencePath(
  evidence: string | undefined,
  workspaceRoot: string | undefined,
  fileExists: ((refPath: string) => boolean) | undefined,
): boolean {
  if (evidence === undefined || evidence.trim() === '') return true;
  const candidate = evidence.trim().replace(/:\d+(?::\d+)?$/, '');
  if (!REPO_PATH_RE.test(evidence.trim())) return true;
  if (fileExists !== undefined) return fileExists(candidate);
  if (workspaceRoot === undefined) return true;
  const root = resolve(workspaceRoot);
  const full = resolve(root, candidate);
  if (!full.startsWith(`${root}/`) && full !== root) return false;
  return existsSync(full);
}

function hintMatchesLine(hint: WorkerStaleMemoryHint, line: string): boolean {
  if (isStructuralOrSuperseded(line)) return false;
  const normLine = normalizeText(line);
  const normClaim = normalizeText(hint.claim);
  if (normClaim.length >= 4 && normLine.includes(normClaim)) return true;
  if (hint.topic !== undefined) {
    const subject = extractMemorySubjectKey(line);
    const normTopic = hint.topic.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
    if (subject !== null && subject === normTopic) return true;
  }
  return false;
}

export function reconcileWorkerStaleMemoryHints(
  deps: MemoryFileDeps,
  options: {
    scope: MemoryScope;
    hints: readonly WorkerStaleMemoryHint[];
    workspaceRoot?: string;
    fileExists?: (refPath: string) => boolean;
    now?: number;
  },
): ReconcileStaleMemoryHintsResult {
  const applied: AppliedStaleMemoryPatch[] = [];
  const skippedProtected: ReconcileStaleMemoryHintsResult['skippedProtected'] = [];
  const unverified: ReconcileStaleMemoryHintsResult['unverified'] = [];
  const unmatched: WorkerStaleMemoryHint[] = [];
  if (options.hints.length === 0) {
    return { applied, skippedProtected, unverified, unmatched };
  }

  const now = options.now ?? Date.now();
  const invalidatedAt = formatDateUtc(now);
  const scopeRoot = memoryScopeRoot(deps.dataDir, options.scope);

  for (const hint of options.hints) {
    if (containsThirdPartyFence(hint)) {
      unverified.push({ hint, reason: 'third_party_fence_rejected' });
      continue;
    }
    if (!verifyEvidencePath(hint.evidence, options.workspaceRoot, options.fileExists)) {
      unverified.push({ hint, reason: `evidence_path_not_found:${hint.evidence ?? ''}` });
      continue;
    }

    const docs = listMemoryScope(deps.dataDir, options.scope);
    let matchedAny = false;

    for (const doc of docs) {
      const protectedHashes = protectedMemoryLineHashes(scopeRoot, doc.relPath);
      const lines = splitMemoryLines(doc.content);
      const trailingEmpty = lines.length > 0 && lines[lines.length - 1] === '';
      if (trailingEmpty) lines.pop();

      const evSuffix =
        hint.evidence !== undefined ? ` (verified via \`${hint.evidence.trim()}\`)` : '';
      const replacementLine =
        hint.topic !== undefined && hint.topic.trim() !== ''
          ? `- ${hint.topic.trim()}: ${hint.actual.trim()}${evSuffix}`
          : `- ${hint.actual.trim()}${evSuffix}`;
      const replacedBy = `${doc.relPath}#${shortLineHash(replacementLine)}`;

      let docModified = false;
      const nextLines: string[] = [];
      for (const line of lines) {
        if (!hintMatchesLine(hint, line)) {
          nextLines.push(line);
          continue;
        }
        matchedAny = true;
        if (protectedHashes.has(memoryLineHash(line))) {
          skippedProtected.push({ relPath: doc.relPath, existingLine: line, hint });
          nextLines.push(line);
          continue;
        }
        nextLines.push(formatSupersededLine(line, invalidatedAt, replacedBy));
        nextLines.push(replacementLine);
        applied.push({
          relPath: doc.relPath,
          previousLine: line,
          replacementLine,
          invalidatedAt,
          replacedBy,
        });
        docModified = true;
      }

      if (docModified) {
        writeMemoryDocumentAtomic(deps, {
          scope: options.scope,
          relPath: doc.relPath,
          content: `${nextLines.join('\n')}\n`,
          expectedBaseVersion: doc.sha256,
          actor: 'coordinator',
        });
      }
    }

    if (!matchedAny) unmatched.push(hint);
  }

  return { applied, skippedProtected, unverified, unmatched };
}
