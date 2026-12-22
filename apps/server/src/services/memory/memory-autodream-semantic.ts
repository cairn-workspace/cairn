import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { HttpError } from '../../lib/errors.js';
import {
  type MemoryDiskFile,
  type MemoryScope,
  memoryScopeRoot,
  splitMemoryLines,
} from './memory-file-layout.js';
import {
  deleteMemoryDocument,
  type MemoryFileDeps,
  readMemoryDocument,
  restoreMemorySnapshot,
} from './memory-files.js';

const AUTODREAM_SNAPSHOTS_FILE = '.autodream-snapshots.json';
const AUTODREAM_MAX_SNAPSHOTS = 20;
const DAY_MS = 24 * 60 * 60 * 1000;

const ISO_DATE_NEARBY_RE = /^\s*[([（【]\s*\d{4}-\d{2}-\d{2}\s*[)\]）】]/;
const BACKTICK_PATH_RE = /`([^`\r\n]{3,200})`/g;
const PATH_LIKE_RE =
  /^(?:apps|packages|scripts|docs|memory|src)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,10}$/;
const SYMBOL_PATH_RE =
  /^((?:apps|packages|scripts|docs|memory|src)\/[A-Za-z0-9._/-]+\.[A-Za-z0-9]{1,10})#([A-Za-z_$][A-Za-z0-9_$]*)$/;
const ENV_FLAG_RE = /^CAIRN_[A-Z0-9_]{3,80}$/;

export type AutoDreamPhase = 'orientation' | 'gather_signal' | 'consolidation' | 'prune_and_index';

export interface AutoDreamPhaseTrace {
  readonly phase: AutoDreamPhase;
  readonly durationMs: number;
  readonly summary: string;
}

export interface AutoDreamModelHint {
  readonly model?: string;
  readonly runtime?: string;
}

export interface AutoDreamFileOrientation {
  readonly relPath: string;
  readonly bytes: number;
  readonly lines: number;
  readonly sha256: string;
  readonly protectedLines: readonly string[];
}

export interface AutoDreamOrientation {
  readonly scope: MemoryScope;
  readonly now: number;
  readonly referenceDateIso: string;
  readonly files: readonly AutoDreamFileOrientation[];
}

export interface AutoDreamSignal {
  readonly newSessionCount: number;
  readonly recentSessionIds: readonly string[];
  readonly relativeDateHits: ReadonlyArray<{ readonly relPath: string; readonly line: string }>;
  readonly deadFileRefs: ReadonlyArray<{
    readonly relPath: string;
    readonly refPath: string;
    readonly line: string;
  }>;
  readonly oversizedTopics: ReadonlyArray<{ readonly relPath: string; readonly bytes: number }>;
}

export interface AutoDreamSemanticUpdate {
  readonly relPath: string;
  readonly content: string;
  readonly removedLines?: readonly string[];
  readonly normalizedDates?: number;
  readonly conflictsResolved?: number;
  readonly deadRefsPruned?: number;
}

export interface AutoDreamRunnerContext {
  readonly scope: MemoryScope;
  readonly now: number;
  readonly referenceDateIso: string;
  readonly model?: AutoDreamModelHint;
  readonly orientation: AutoDreamOrientation;
  readonly signal: AutoDreamSignal;
  readonly files: ReadonlyArray<{
    readonly relPath: string;
    readonly content: string;
    readonly sha256: string;
    readonly protectedLines: readonly string[];
  }>;
  readonly maxIndexLines: number;
  readonly maxIndexBytes: number;
  readonly maxTopicBytes: number;
}

export interface AutoDreamRunnerOutput {
  readonly updates: readonly AutoDreamSemanticUpdate[];
  readonly modelUsed?: string;
}

export type AutoDreamConsolidationRunner = (
  ctx: AutoDreamRunnerContext,
) => Promise<AutoDreamRunnerOutput>;

export interface AutoDreamFileSnapshot {
  readonly relPath: string;
  readonly beforeSha256: string | null;
  readonly afterSha256: string;
}

export interface AutoDreamSnapshotRecord {
  readonly id: string;
  readonly createdAt: number;
  readonly mode: 'semantic' | 'deterministic-fallback' | 'deterministic';
  readonly modelUsed?: string;
  readonly files: readonly AutoDreamFileSnapshot[];
}

export interface AutoDreamUndoResult {
  readonly restored: boolean;
  readonly snapshotId: string | null;
  readonly filesRestored: string[];
  readonly filesDeleted: string[];
  readonly conflictsSkipped: number;
}

interface SnapshotManifest {
  version: 1;
  snapshots: AutoDreamSnapshotRecord[];
}

export function formatIsoDateUtc(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function normalizedHash(line: string): string {
  const normalized = line.replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 8);
}

export function normalizeRelativeDates(
  line: string,
  now: number,
): { readonly line: string; readonly count: number } {
  let count = 0;
  let result = line;

  const replaceMatch = (match: string, offset: number, full: string, deltaDays: number): string => {
    const after = full.slice(offset + match.length, offset + match.length + 16);
    if (ISO_DATE_NEARBY_RE.test(after)) return match;
    count += 1;
    return formatIsoDateUtc(now + deltaDays * DAY_MS);
  };

  result = result.replace(/\b(\d{1,3})\s+days?\s+ago\b/gi, (m, n: string, off: number, s: string) =>
    replaceMatch(m, off, s, -Number(n)),
  );
  result = result.replace(/\bin\s+(\d{1,3})\s+days?\b/gi, (m, n: string, off: number, s: string) =>
    replaceMatch(m, off, s, Number(n)),
  );
  result = result.replace(/\byesterday\b/gi, (m, off: number, s: string) =>
    replaceMatch(m, off, s, -1),
  );
  result = result.replace(/\btoday\b/gi, (m, off: number, s: string) => replaceMatch(m, off, s, 0));
  result = result.replace(/\btomorrow\b/gi, (m, off: number, s: string) =>
    replaceMatch(m, off, s, 1),
  );
  result = result.replace(/\blast\s+week\b/gi, (m, off: number, s: string) =>
    replaceMatch(m, off, s, -7),
  );
  result = result.replace(/\bnext\s+week\b/gi, (m, off: number, s: string) =>
    replaceMatch(m, off, s, 7),
  );
  result = result.replace(/(\d{1,3})\s*天前/g, (m, n: string, off: number, s: string) =>
    replaceMatch(m, off, s, -Number(n)),
  );
  result = result.replace(/昨天/g, (m, off: number, s: string) => replaceMatch(m, off, s, -1));
  result = result.replace(/今天/g, (m, off: number, s: string) => replaceMatch(m, off, s, 0));
  result = result.replace(/明天/g, (m, off: number, s: string) => replaceMatch(m, off, s, 1));
  result = result.replace(/上周/g, (m, off: number, s: string) => replaceMatch(m, off, s, -7));
  result = result.replace(/下周/g, (m, off: number, s: string) => replaceMatch(m, off, s, 7));

  return { line: result, count };
}

export function extractFileReferences(line: string): string[] {
  const refs: string[] = [];
  BACKTICK_PATH_RE.lastIndex = 0;
  for (const match of line.matchAll(BACKTICK_PATH_RE)) {
    const candidate = (match[1] ?? '').trim().replace(/:\d+(?::\d+)?$/, '');
    if (PATH_LIKE_RE.test(candidate)) refs.push(candidate);
  }
  return refs;
}

export function createDefaultFileChecker(
  files: readonly MemoryDiskFile[],
  workspaceRoot?: string,
  customChecker?: (refPath: string) => boolean,
): ((refPath: string) => boolean) | null {
  if (customChecker !== undefined) return customChecker;
  const knownMemoryPaths = new Set(files.map((f) => f.relPath));
  if (workspaceRoot === undefined) {
    return (refPath: string) => {
      if (refPath.startsWith('memory/')) return knownMemoryPaths.has(refPath);
      return true;
    };
  }
  const resolvedRoot = resolve(workspaceRoot);
  return (refPath: string) => {
    if (refPath.startsWith('memory/')) return knownMemoryPaths.has(refPath);
    const full = resolve(resolvedRoot, refPath);
    if (!full.startsWith(`${resolvedRoot}/`) && full !== resolvedRoot) return true;
    return existsSync(full);
  };
}

export function preserveProtectedLines(content: string, protectedLines: readonly string[]): string {
  if (protectedLines.length === 0) return content;
  const lines = splitMemoryLines(content);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const presentHashes = new Set(lines.map((l) => normalizedHash(l)));
  const missing = protectedLines.filter((l) => !presentHashes.has(normalizedHash(l)));
  if (missing.length === 0) return content;
  const insertAt = lines.length > 0 && lines[0]?.trim().startsWith('#') ? 1 : 0;
  lines.splice(insertAt, 0, ...missing);
  return `${lines.join('\n')}\n`;
}

function readSnapshotManifest(scopeRoot: string): SnapshotManifest {
  const path = join(scopeRoot, AUTODREAM_SNAPSHOTS_FILE);
  if (!existsSync(path)) return { version: 1, snapshots: [] };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<SnapshotManifest>;
    if (parsed.version !== 1 || !Array.isArray(parsed.snapshots)) {
      return { version: 1, snapshots: [] };
    }
    return { version: 1, snapshots: parsed.snapshots };
  } catch {
    return { version: 1, snapshots: [] };
  }
}

function writeSnapshotManifest(scopeRoot: string, manifest: SnapshotManifest): void {
  mkdirSync(scopeRoot, { recursive: true, mode: 0o700 });
  const target = join(scopeRoot, AUTODREAM_SNAPSHOTS_FILE);
  const temp = join(
    dirname(target),
    `.autodream-snapshots.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  try {
    writeFileSync(temp, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    renameSync(temp, target);
    chmodSync(target, 0o600);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

export function listAutoDreamSnapshots(
  dataDir: string,
  scope: MemoryScope,
): readonly AutoDreamSnapshotRecord[] {
  return readSnapshotManifest(memoryScopeRoot(dataDir, scope)).snapshots;
}

export function recordAutoDreamSnapshot(
  scopeRoot: string,
  input: {
    readonly createdAt: number;
    readonly mode: AutoDreamSnapshotRecord['mode'];
    readonly modelUsed?: string;
    readonly files: readonly AutoDreamFileSnapshot[];
  },
): AutoDreamSnapshotRecord {
  const record: AutoDreamSnapshotRecord = {
    id: `dream-${input.createdAt}-${randomUUID().slice(0, 8)}`,
    createdAt: input.createdAt,
    mode: input.mode,
    ...(input.modelUsed !== undefined ? { modelUsed: input.modelUsed } : {}),
    files: input.files,
  };
  const manifest = readSnapshotManifest(scopeRoot);
  const snapshots = [record, ...manifest.snapshots].slice(0, AUTODREAM_MAX_SNAPSHOTS);
  writeSnapshotManifest(scopeRoot, { version: 1, snapshots });
  return record;
}

export function undoAutoDreamSnapshot(
  deps: MemoryFileDeps,
  options: {
    readonly scope: MemoryScope;
    readonly snapshotId?: string;
  },
): AutoDreamUndoResult {
  const scopeRoot = memoryScopeRoot(deps.dataDir, options.scope);
  const manifest = readSnapshotManifest(scopeRoot);
  const target =
    options.snapshotId !== undefined
      ? manifest.snapshots.find((s) => s.id === options.snapshotId)
      : manifest.snapshots[0];
  if (target === undefined) {
    return {
      restored: false,
      snapshotId: null,
      filesRestored: [],
      filesDeleted: [],
      conflictsSkipped: 0,
    };
  }

  const filesRestored: string[] = [];
  const filesDeleted: string[] = [];
  let conflictsSkipped = 0;

  for (const entry of target.files) {
    const live = readMemoryDocument(deps.dataDir, options.scope, entry.relPath);
    if (entry.beforeSha256 === null) {
      if (live === null) continue;
      if (live.sha256 !== entry.afterSha256) {
        conflictsSkipped += 1;
        continue;
      }
      try {
        deleteMemoryDocument(deps, {
          scope: options.scope,
          relPath: entry.relPath,
          expectedBaseVersion: live.sha256,
        });
        filesDeleted.push(entry.relPath);
      } catch (error) {
        if (error instanceof HttpError && error.status === 409) {
          conflictsSkipped += 1;
          continue;
        }
        throw error;
      }
      continue;
    }
    if (live === null || live.sha256 !== entry.afterSha256) {
      conflictsSkipped += 1;
      continue;
    }
    try {
      restoreMemorySnapshot(deps, {
        scope: options.scope,
        relPath: entry.relPath,
        sha256: entry.beforeSha256,
        baseVersion: live.sha256,
        actor: 'owner',
      });
      filesRestored.push(entry.relPath);
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) {
        conflictsSkipped += 1;
        continue;
      }
      throw error;
    }
  }

  return {
    restored: filesRestored.length > 0 || filesDeleted.length > 0,
    snapshotId: target.id,
    filesRestored,
    filesDeleted,
    conflictsSkipped,
  };
}

export interface MemoryZombieReference {
  readonly kind: 'file' | 'symbol' | 'flag';
  readonly raw: string;
  readonly path?: string;
  readonly symbol?: string;
  readonly flag?: string;
}

export interface AutoDreamZombieReminder {
  readonly relPath: string;
  readonly line: string;
  readonly deadRefs: readonly string[];
}

export function extractZombieReferences(line: string): MemoryZombieReference[] {
  const refs: MemoryZombieReference[] = [];
  BACKTICK_PATH_RE.lastIndex = 0;
  for (const match of line.matchAll(BACKTICK_PATH_RE)) {
    const raw = (match[1] ?? '').trim();
    if (raw === '') continue;
    const sym = SYMBOL_PATH_RE.exec(raw);
    if (sym !== null) {
      const path = sym[1] ?? '';
      const symbol = sym[2] ?? '';
      refs.push({ kind: 'symbol', raw, path, symbol });
      continue;
    }
    const withoutLine = raw.replace(/:\d+(?::\d+)?$/, '');
    if (PATH_LIKE_RE.test(withoutLine)) {
      refs.push({ kind: 'file', raw: withoutLine, path: withoutLine });
      continue;
    }
    if (ENV_FLAG_RE.test(raw)) {
      refs.push({ kind: 'flag', raw, flag: raw });
    }
  }
  return refs;
}

export function createDefaultZombieChecker(
  files: readonly MemoryDiskFile[],
  options: {
    workspaceRoot?: string;
    fileExists?: (refPath: string) => boolean;
    symbolExists?: (refPath: string, symbol: string) => boolean;
    flagExists?: (flag: string) => boolean;
  },
): (ref: MemoryZombieReference) => boolean {
  const fileChecker = createDefaultFileChecker(files, options.workspaceRoot, options.fileExists);
  const resolvedRoot = options.workspaceRoot !== undefined ? resolve(options.workspaceRoot) : null;
  const fileContentCache = new Map<string, string | null>();

  const readWorkspaceFile = (refPath: string): string | null => {
    if (fileContentCache.has(refPath)) return fileContentCache.get(refPath) ?? null;
    if (resolvedRoot === null) {
      fileContentCache.set(refPath, null);
      return null;
    }
    const full = resolve(resolvedRoot, refPath);
    if (!full.startsWith(`${resolvedRoot}/`) && full !== resolvedRoot) {
      fileContentCache.set(refPath, null);
      return null;
    }
    try {
      const text = readFileSync(full, 'utf8');
      fileContentCache.set(refPath, text);
      return text;
    } catch {
      fileContentCache.set(refPath, null);
      return null;
    }
  };

  return (ref: MemoryZombieReference): boolean => {
    if (ref.kind === 'file' && ref.path !== undefined) {
      return fileChecker !== null ? fileChecker(ref.path) : true;
    }
    if (ref.kind === 'symbol' && ref.path !== undefined && ref.symbol !== undefined) {
      if (fileChecker !== null && !fileChecker(ref.path)) return false;
      if (options.symbolExists !== undefined) return options.symbolExists(ref.path, ref.symbol);
      if (resolvedRoot === null) return true;
      const text = readWorkspaceFile(ref.path);
      if (text === null) return false;
      const escaped = ref.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`\\b${escaped}\\b`).test(text);
    }
    if (ref.kind === 'flag' && ref.flag !== undefined) {
      if (options.flagExists !== undefined) return options.flagExists(ref.flag);
      return true;
    }
    return true;
  };
}
