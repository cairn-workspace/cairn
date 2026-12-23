import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { redactSecrets, WORKSPACE_MARKERS } from '@cairn/shared';
import { sha256Text } from '@cairn/shared/sha256-text';
import { HttpError } from '../../lib/errors.js';

export const BULLET_PREFIX_RE = /^\s*[-*]\s+/;
export const MEMORY_INDEX_MAX_LINES = 200;
export const MEMORY_INDEX_MAX_BYTES = 25 * 1024;

export type MemoryScopeKind = 'team' | 'project' | 'agent';
export type MemoryFileKind = 'index' | 'topic' | 'journal';

export interface MemoryScope {
  teamId: string;
  projectId?: string | null;
  agentId?: string | null;
}

export interface MemoryDiskFile {
  docKey: string;
  teamId: string;
  projectId: string | null;
  agentId: string | null;
  scope: MemoryScopeKind;
  relPath: string;
  absPath: string;
  kind: MemoryFileKind;
  title: string;
  content: string;
  sha256: string;
  size: number;
  mtimeMs: number;
  updatedAt: number;
}

export interface MemoryVersionInfo {
  sha256: string;
  fileName: string;
  path: string;
  size: number;
  createdAt: number;
}

export interface AtomicMemoryWriteResult {
  document: MemoryDiskFile;
  before: MemoryDiskFile | null;
  changed: boolean;
  redactedCount: number;
  promptInjectionsSanitized: number;
}

const MEMORY_LINE_BREAK_RE = /\r\n|[\r\n\u2028\u2029]/;
export const MEMORY_TRAILING_LINE_BREAK_RE = /(?:\r\n|[\r\n\u2028\u2029])*$/;
export const STALE_MEMORY_MARKER_RE =
  /\[(?:deprecated|stale|superseded)\]|(?:已废弃|已过时|不再使用)/i;
export const STRIKETHROUGH_BULLET_RE = /^\s*[-*]\s*~~.+~~/;
export const TRAILING_PUNCT_RE = /[.。;；]+$/;

const URL_USERINFO_RE = /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^\s/@:]+:[^\s/@]+)@/g;
const BEARER_EDGE_RE =
  /\bBearer(?::[ \t]*|[ \t]+)(?!\[REDACTED\])(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s"'\r\n]+)/gi;
const SK_EDGE_RE = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{8,}/g;
const FORGED_SYSTEM_BLOCK_RE =
  /<\s*(system-reminder|system|system[-_]prompt|system[-_]instructions|instructions|cairn-(?:compaction-state|system|memory|context|instruction))\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>|<<SYS>>[\s\S]*?<<\/SYS>>|\[INST\][\s\S]*?\[\/INST\]/gi;
const FORGED_SYSTEM_TAG_RE =
  /<\s*\/?\s*(?:system-reminder|system|system[-_]prompt|system[-_]instructions|instructions|cairn-(?:compaction-state|system|memory|context|instruction))\b[^>]*>|<\|(?:im_start|im_end|system|endoftext)\|>|<<\/?SYS>>|\[\/?INST\]/gi;

const LOCK_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const LOCK_TIMEOUT_MS = 500;
const LOCK_STALE_MS = 10_000;

export function isHiddenControlOrInvisibleCodePoint(cp: number): boolean {
  if (cp <= 0x1f) return cp !== 0x09 && cp !== 0x0a && cp !== 0x0d;
  if (cp >= 0x7f && cp <= 0x9f) return true;
  if (cp === 0x00ad || cp === 0x034f || cp === 0x061c || cp === 0x180e || cp === 0xfeff)
    return true;
  if (cp >= 0x200b && cp <= 0x200f) return true;
  if (cp >= 0x202a && cp <= 0x202e) return true;
  if (cp >= 0x2060 && cp <= 0x2069) return true;
  return cp >= 0xe0000 && cp <= 0xe007f;
}

function stripHiddenControlAndInvisibleChars(text: string): { value: string; stripped: number } {
  let stripped = 0;
  let out = '';
  for (const ch of text) {
    const cp = ch.codePointAt(0);
    if (cp !== undefined && isHiddenControlOrInvisibleCodePoint(cp)) {
      stripped += 1;
      continue;
    }
    out += ch;
  }
  return { value: stripped === 0 ? text : out, stripped };
}

export function splitMemoryLines(text: string): string[] {
  return text.split(MEMORY_LINE_BREAK_RE);
}

export function redactMemorySecrets(text: string): {
  value: string;
  count: number;
  promptInjectionsSanitized: number;
} {
  const base = redactSecrets(text);
  let count = base.count;
  let promptInjectionsSanitized = 0;
  let value = String(base.value);
  value = value.replace(URL_USERINFO_RE, (match, scheme: string, userinfo: string) => {
    if (userinfo === '[REDACTED]' || userinfo === '[REDACTED]:[REDACTED]') return match;
    count += 1;
    return `${scheme}[REDACTED]@`;
  });
  value = value.replace(BEARER_EDGE_RE, () => {
    count += 1;
    return 'Bearer [REDACTED]';
  });
  value = value.replace(SK_EDGE_RE, () => {
    count += 1;
    return '[REDACTED]';
  });
  const stripped = stripHiddenControlAndInvisibleChars(value);
  if (stripped.stripped > 0) {
    value = stripped.value;
    count += stripped.stripped;
    promptInjectionsSanitized += stripped.stripped;
  }
  value = value.replace(FORGED_SYSTEM_BLOCK_RE, () => {
    count += 1;
    promptInjectionsSanitized += 1;
    return '[REDACTED_PROMPT_INJECTION]';
  });
  value = value.replace(FORGED_SYSTEM_TAG_RE, () => {
    count += 1;
    promptInjectionsSanitized += 1;
    return '[REDACTED_PROMPT_INJECTION]';
  });
  return { value, count, promptInjectionsSanitized };
}

function safeSegment(value: string, label: string): string {
  if (
    value === '' ||
    value === '.' ||
    value === '..' ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new HttpError(400, `unsafe memory ${label}`);
  }
  return value;
}

function memoryScopeKind(scope: MemoryScope): MemoryScopeKind {
  if (scope.agentId !== undefined && scope.agentId !== null) return 'agent';
  if (scope.projectId !== undefined && scope.projectId !== null) return 'project';
  return 'team';
}

export function memoryScopeRoot(dataDir: string, scope: MemoryScope): string {
  const teamId = safeSegment(scope.teamId, 'team id');
  const root = join(dataDir, 'memory', 'teams', teamId);
  const kind = memoryScopeKind(scope);
  if (kind === 'agent')
    return resolve(join(root, 'agents', safeSegment(scope.agentId ?? '', 'agent id')));
  if (kind === 'project') {
    return resolve(join(root, 'projects', safeSegment(scope.projectId ?? '', 'project id')));
  }
  return resolve(join(root, 'team'));
}

function normalizeMemoryRelPath(relPath: string): string {
  if (relPath.includes('\0') || relPath.includes('\\')) {
    throw new HttpError(400, `invalid memory path ${relPath}`);
  }
  const normalized = relPath.replace(/^\/+/, '').replace(/\/+/g, '/');
  if (
    normalized === '' ||
    normalized.startsWith('/') ||
    normalized
      .split('/')
      .some(
        (part) =>
          part === '' ||
          part !== part.trim() ||
          part === '.' ||
          part === '..' ||
          part.startsWith('.'),
      )
  ) {
    throw new HttpError(400, `invalid memory path ${relPath}`);
  }
  return normalized;
}

function memoryFileKind(relPath: string): MemoryFileKind {
  const normalized = normalizeMemoryRelPath(relPath);
  if (normalized === WORKSPACE_MARKERS.memoryIndex) return 'index';
  if (normalized === '_removed.md') return 'topic';
  if (/^memory\/[^/]+\.md$/.test(normalized)) return 'topic';
  if (/^journal\/\d{4}-\d{2}\.md$/.test(normalized)) return 'journal';
  throw new HttpError(400, `invalid memory path ${relPath}`);
}

export function normalizeMemoryDocumentPath(relPath: string): string {
  const normalized = normalizeMemoryRelPath(relPath);
  memoryFileKind(normalized);
  return normalized;
}

function appendMdSuffix(name: string): string {
  return /\.md$/i.test(name) ? `${name.slice(0, -3)}.md` : `${name}.md`;
}

export function canonicalMemoryDocumentPath(path: string): string {
  const raw = path.trim();
  if (raw === '') throw new HttpError(400, 'memory path is required');
  if (raw === WORKSPACE_MARKERS.memoryIndex) return normalizeMemoryDocumentPath(raw);
  if (!raw.includes('/')) {
    if (raw === '.' || raw === '..' || raw.startsWith('.')) {
      throw new HttpError(400, `invalid memory path ${path}`);
    }
    return normalizeMemoryDocumentPath(`memory/${appendMdSuffix(raw)}`);
  }
  if (raw.startsWith('memory/')) {
    const fileName = raw.slice('memory/'.length);
    if (
      fileName !== '' &&
      fileName === fileName.trim() &&
      !fileName.includes('/') &&
      fileName !== '.' &&
      fileName !== '..' &&
      !fileName.startsWith('.')
    ) {
      return normalizeMemoryDocumentPath(`memory/${appendMdSuffix(fileName)}`);
    }
  }
  return normalizeMemoryDocumentPath(raw);
}

export function canonicalMemoryTopicRenamePath(title: string): string {
  const destination = canonicalMemoryDocumentPath(title);
  const fileName = basename(destination);
  if (destination === WORKSPACE_MARKERS.memoryIndex || fileName === WORKSPACE_MARKERS.memoryIndex) {
    throw new HttpError(400, 'MEMORY.md is reserved for the index');
  }
  if (fileName === '_removed.md' || !/^memory\/[^/]+\.md$/.test(destination)) {
    throw new HttpError(400, `invalid memory path ${title}`);
  }
  return destination;
}

export function memoryDocKey(scope: MemoryScope, relPath: string): string {
  return sha256Text(
    JSON.stringify([
      scope.teamId,
      scope.projectId ?? null,
      scope.agentId ?? null,
      memoryScopeKind(scope),
      normalizeMemoryDocumentPath(relPath),
    ]),
  );
}

function memoryDocumentTitle(relPath: string): string {
  return basename(normalizeMemoryDocumentPath(relPath));
}

function memoryAbsPath(dataDir: string, scope: MemoryScope, relPath: string): string {
  const root = memoryScopeRoot(dataDir, scope);
  const normalized = normalizeMemoryDocumentPath(relPath);
  const abs = resolve(join(root, normalized));
  if (abs !== root && !abs.startsWith(root + sep)) {
    throw new HttpError(400, `memory path escapes its scope: ${relPath}`);
  }
  return abs;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function assertNoSymlink(dataDir: string, abs: string): void {
  const memoryBase = resolve(join(dataDir, 'memory'));
  const resolvedAbs = resolve(abs);
  if (resolvedAbs !== memoryBase && !resolvedAbs.startsWith(memoryBase + sep)) {
    throw new HttpError(400, 'memory path escapes memory root');
  }
  const baseStat = lstatOrNull(memoryBase);
  if (baseStat === null) return;
  if (baseStat.isSymbolicLink()) {
    throw new HttpError(409, 'memory root is a symlink');
  }
  const relative = resolvedAbs.slice(memoryBase.length + 1);
  let cursor = memoryBase;
  let deepestExisting = memoryBase;
  for (const part of relative.split(sep)) {
    if (part === '') continue;
    cursor = join(cursor, part);
    const st = lstatOrNull(cursor);
    if (st === null) break;
    if (st.isSymbolicLink()) {
      throw new HttpError(409, `memory path contains a symlink: ${relative}`);
    }
    deepestExisting = cursor;
  }
  const realBase = realpathSync(memoryBase);
  const realDeepest = realpathSync(deepestExisting);
  if (realDeepest !== realBase && !realDeepest.startsWith(realBase + sep)) {
    throw new HttpError(409, `memory path escapes memory root: ${relative}`);
  }
}

function secureMkdir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function diskFile(
  dataDir: string,
  scope: MemoryScope,
  relPath: string,
  stats?: Stats,
): MemoryDiskFile | null {
  const normalized = normalizeMemoryDocumentPath(relPath);
  const abs = memoryAbsPath(dataDir, scope, normalized);
  assertNoSymlink(dataDir, abs);
  const st = stats ?? statOrNull(abs);
  if (st === null || !st.isFile()) return null;
  const content = readFileSync(abs, 'utf8');
  const sha256 = sha256Text(content);
  const updatedAt = Math.round(st.mtimeMs);
  return {
    docKey: memoryDocKey(scope, normalized),
    teamId: scope.teamId,
    projectId: scope.projectId ?? null,
    agentId: scope.agentId ?? null,
    scope: memoryScopeKind(scope),
    relPath: normalized,
    absPath: abs,
    kind: memoryFileKind(normalized),
    title: memoryDocumentTitle(normalized),
    content,
    sha256,
    size: Buffer.byteLength(content),
    mtimeMs: st.mtimeMs,
    updatedAt,
  };
}

export function readMemoryDocument(
  dataDir: string,
  scope: MemoryScope,
  relPath: string,
): MemoryDiskFile | null {
  return diskFile(dataDir, scope, relPath);
}

function versionsDir(dataDir: string, scope: MemoryScope, relPath: string): string {
  return join(
    memoryScopeRoot(dataDir, scope),
    '.versions',
    sha256Text(normalizeMemoryDocumentPath(relPath)),
  );
}

function snapshotMemoryDocument(
  dataDir: string,
  scope: MemoryScope,
  document: MemoryDiskFile,
): string {
  const dir = versionsDir(dataDir, scope, document.relPath);
  assertNoSymlink(dataDir, dir);
  secureMkdir(dir);
  const target = join(dir, `${document.sha256}.md`);
  assertNoSymlink(dataDir, target);
  if (!existsSync(target)) {
    copyFileSync(document.absPath, target);
    chmodSync(target, 0o600);
  }
  return target;
}

export function listMemoryVersions(
  dataDir: string,
  scope: MemoryScope,
  relPath: string,
): MemoryVersionInfo[] {
  const dir = versionsDir(dataDir, scope, relPath);
  assertNoSymlink(dataDir, dir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /^[0-9a-f]{64}\.md$/.test(entry.name))
    .map((entry) => {
      const path = join(dir, entry.name);
      const st = statSync(path);
      return {
        sha256: entry.name.slice(0, -3),
        fileName: entry.name,
        path,
        size: st.size,
        createdAt: Math.round(st.mtimeMs),
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt || a.sha256.localeCompare(b.sha256));
}

export function writeMemoryVersionBytes(
  dataDir: string,
  scope: MemoryScope,
  relPath: string,
  content: string,
): string {
  const sha256 = sha256Text(content);
  const dir = versionsDir(dataDir, scope, relPath);
  assertNoSymlink(dataDir, dir);
  secureMkdir(dir);
  const target = join(dir, `${sha256}.md`);
  assertNoSymlink(dataDir, target);
  if (!existsSync(target)) writeAtomic(target, content);
  return sha256;
}

export function memorySnapshotContent(
  dataDir: string,
  scope: MemoryScope,
  relPath: string,
  sha256: string,
): string | null {
  if (!/^[0-9a-f]{64}$/.test(sha256)) return null;
  const path = join(versionsDir(dataDir, scope, relPath), `${sha256}.md`);
  assertNoSymlink(dataDir, path);
  if (!existsSync(path)) return null;
  const content = readFileSync(path, 'utf8');
  return sha256Text(content) === sha256 ? content : null;
}

function tombstonePath(dataDir: string, scope: MemoryScope, relPath: string): string {
  return join(versionsDir(dataDir, scope, relPath), 'deleted');
}

export function memoryTombstoneVersion(
  dataDir: string,
  scope: MemoryScope,
  relPath: string,
): string | null {
  const path = tombstonePath(dataDir, scope, relPath);
  assertNoSymlink(dataDir, path);
  if (!existsSync(path)) return null;
  const sha = readFileSync(path, 'utf8').trim();
  return /^[0-9a-f]{64}$/.test(sha) ? `deleted:${sha}` : null;
}

function writeTombstone(dataDir: string, scope: MemoryScope, document: MemoryDiskFile): void {
  const path = tombstonePath(dataDir, scope, document.relPath);
  secureMkdir(dirname(path));
  writeFileSync(path, `${document.sha256}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(path, 0o600);
}

function clearTombstone(dataDir: string, scope: MemoryScope, relPath: string): void {
  const path = tombstonePath(dataDir, scope, relPath);
  if (existsSync(path)) unlinkSync(path);
}

function writeAtomic(abs: string, content: string): void {
  const temp = join(
    dirname(abs),
    `.${basename(abs)}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`,
  );
  let fd: number | null = null;
  try {
    fd = openSync(temp, 'wx', 0o600);
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(temp, 0o600);
    renameSync(temp, abs);
    chmodSync(abs, 0o600);
  } finally {
    if (fd !== null) closeSync(fd);
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

function withMemoryFileLock<T>(abs: string, fn: () => T): T {
  const lockPath = join(dirname(abs), `.${basename(abs)}.lock`);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  let fd: number | null = null;
  while (fd === null) {
    try {
      fd = openSync(lockPath, 'wx', 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const st = lstatOrNull(lockPath);
      if (st !== null && Date.now() - st.mtimeMs > LOCK_STALE_MS) {
        try {
          unlinkSync(lockPath);
        } catch {
          // Another waiter removed the stale lock first.
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new HttpError(409, `concurrent memory write in progress for ${basename(abs)}`);
      }
      Atomics.wait(LOCK_WAIT_BUFFER, 0, 0, 2);
    }
  }
  try {
    return fn();
  } finally {
    try {
      closeSync(fd);
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        // Ignore if already removed.
      }
    }
  }
}

export function writeMemoryDocumentAtomicLayout(
  dataDir: string,
  scope: MemoryScope,
  relPath: string,
  content: string,
  options: {
    expectedBaseVersion?: string;
    snapshot?: boolean;
    createOnly?: boolean;
    enforceProtectedLines?: boolean;
  } = {},
): AtomicMemoryWriteResult {
  const normalized = normalizeMemoryDocumentPath(relPath);
  const abs = memoryAbsPath(dataDir, scope, normalized);
  assertNoSymlink(dataDir, abs);
  secureMkdir(dirname(abs));
  return withMemoryFileLock(abs, () => {
    assertNoSymlink(dataDir, abs);
    const before = readMemoryDocument(dataDir, scope, normalized);
    if (options.createOnly === true && before !== null) {
      throw new HttpError(409, `memory file ${normalized} already exists`);
    }
    if (
      options.expectedBaseVersion !== undefined &&
      (before === null || before.sha256 !== options.expectedBaseVersion)
    ) {
      throw new HttpError(
        409,
        `stale memory base for ${normalized}; current ${before?.sha256 ?? 'missing'}`,
      );
    }
    const redacted = redactMemorySecrets(content);
    const nextContent = redacted.value;
    if (options.enforceProtectedLines === true && before !== null) {
      const protectedHashes = protectedMemoryLineHashes(
        memoryScopeRoot(dataDir, scope),
        normalized,
      );
      if (protectedHashes.size > 0) {
        const nextHashes = new Set(splitMemoryLines(nextContent).map(memoryLineHash));
        const missing: string[] = [];
        const missingHashes = new Set<string>();
        for (const line of splitMemoryLines(before.content)) {
          const hash = memoryLineHash(line);
          if (!protectedHashes.has(hash) || nextHashes.has(hash) || missingHashes.has(hash)) {
            continue;
          }
          missingHashes.add(hash);
          missing.push(line);
        }
        if (missing.length > 0) {
          const label = missing.length === 1 ? 'line' : 'lines';
          throw new HttpError(
            409,
            `protected owner ${label} missing from ${normalized}: ${missing.join('; ')}`,
          );
        }
      }
    }
    if (before !== null && before.content === nextContent) {
      return {
        document: before,
        before,
        changed: false,
        redactedCount: redacted.count,
        promptInjectionsSanitized: redacted.promptInjectionsSanitized,
      };
    }
    if (before !== null && options.snapshot !== false)
      snapshotMemoryDocument(dataDir, scope, before);
    writeAtomic(abs, nextContent);
    clearTombstone(dataDir, scope, normalized);
    const document = readMemoryDocument(dataDir, scope, normalized);
    if (document === null) throw new Error(`memory write did not materialize: ${normalized}`);
    return {
      document,
      before,
      changed: true,
      redactedCount: redacted.count,
      promptInjectionsSanitized: redacted.promptInjectionsSanitized,
    };
  });
}

export function deleteMemoryDocumentLayout(
  dataDir: string,
  scope: MemoryScope,
  relPath: string,
  options: { expectedBaseVersion?: string } = {},
): { before: MemoryDiskFile; tombstoneVersion: string } {
  const normalized = normalizeMemoryDocumentPath(relPath);
  const abs = memoryAbsPath(dataDir, scope, normalized);
  assertNoSymlink(dataDir, abs);
  if (!existsSync(dirname(abs))) {
    throw new HttpError(404, `memory file ${normalized}`);
  }
  return withMemoryFileLock(abs, () => {
    const before = readMemoryDocument(dataDir, scope, normalized);
    if (before === null) throw new HttpError(404, `memory file ${normalized}`);
    if (
      options.expectedBaseVersion !== undefined &&
      before.sha256 !== options.expectedBaseVersion
    ) {
      throw new HttpError(409, `stale memory base for ${normalized}; current ${before.sha256}`);
    }
    snapshotMemoryDocument(dataDir, scope, before);
    writeTombstone(dataDir, scope, before);
    unlinkSync(before.absPath);
    return { before, tombstoneVersion: `deleted:${before.sha256}` };
  });
}

function appendScopeFiles(dataDir: string, scope: MemoryScope, out: MemoryDiskFile[]): void {
  const root = memoryScopeRoot(dataDir, scope);
  const add = (relPath: string) => {
    try {
      const file = readMemoryDocument(dataDir, scope, relPath);
      if (file !== null) out.push(file);
    } catch {
      // Non-canonical file names inside memory/ and journal/ are operator data, not memory documents.
    }
  };
  add(WORKSPACE_MARKERS.memoryIndex);
  for (const directory of ['memory', 'journal'] as const) {
    const dir = join(root, directory);
    const dirStat = lstatOrNull(dir);
    if (dirStat === null || dirStat.isSymbolicLink() || !dirStat.isDirectory()) continue;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || entry.name.startsWith('.')) continue;
      add(`${directory}/${entry.name}`);
    }
  }
}

export function listMemoryScope(dataDir: string, scope: MemoryScope): MemoryDiskFile[] {
  const files: MemoryDiskFile[] = [];
  appendScopeFiles(dataDir, scope, files);
  return files.sort((a, b) => a.relPath.localeCompare(b.relPath));
}

export function listMemoryScopes(dataDir: string, teamId?: string): MemoryScope[] {
  const teamsRoot = join(dataDir, 'memory', 'teams');
  if (!existsSync(teamsRoot)) return [];
  const scopes: MemoryScope[] = [];
  for (const teamEntry of readdirSync(teamsRoot, { withFileTypes: true })) {
    if (!teamEntry.isDirectory() || (teamId !== undefined && teamEntry.name !== teamId)) continue;
    const teamScope = { teamId: teamEntry.name };
    scopes.push(teamScope);
    for (const [dir, key] of [
      ['projects', 'projectId'],
      ['agents', 'agentId'],
    ] as const) {
      const parent = join(teamsRoot, teamEntry.name, dir);
      if (!existsSync(parent)) continue;
      for (const entry of readdirSync(parent, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        scopes.push({ ...teamScope, [key]: entry.name });
      }
    }
  }
  return scopes;
}

export function listAllMemoryFiles(dataDir: string, teamId?: string): MemoryDiskFile[] {
  return listMemoryScopes(dataDir, teamId).flatMap((scope) => listMemoryScope(dataDir, scope));
}

function normalizedMemoryLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

export function memoryLineHash(line: string): string {
  return sha256Text(normalizedMemoryLine(line)).slice(0, 8);
}

export function memoryLineRef(lineNumber: number, line: string): string {
  return `L${lineNumber}#${memoryLineHash(line)}`;
}

interface ProtectionManifest {
  version: 1;
  paths: Record<string, string[]>;
}

function protectionPath(root: string): string {
  return join(root, '.memory-protection.json');
}

function readMemoryProtection(root: string): ProtectionManifest {
  const path = protectionPath(root);
  if (!existsSync(path)) return { version: 1, paths: {} };
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ProtectionManifest;
    if (parsed.version !== 1 || parsed.paths === null || typeof parsed.paths !== 'object') {
      return { version: 1, paths: {} };
    }
    return { version: 1, paths: parsed.paths };
  } catch {
    return { version: 1, paths: {} };
  }
}

function writeMemoryProtection(root: string, manifest: ProtectionManifest): void {
  secureMkdir(root);
  writeAtomic(protectionPath(root), `${JSON.stringify(manifest, null, 2)}\n`);
}

export function protectedMemoryLineHashes(root: string, relPath: string): Set<string> {
  return new Set(readMemoryProtection(root).paths[normalizeMemoryDocumentPath(relPath)] ?? []);
}

export function updateMemoryProtection(
  root: string,
  relPath: string,
  before: string | null,
  after: string | null,
  ownerWritten: boolean,
): void {
  const normalized = normalizeMemoryDocumentPath(relPath);
  const manifest = readMemoryProtection(root);
  const existing = new Set(manifest.paths[normalized] ?? []);
  const beforeLines = new Set(
    splitMemoryLines(before ?? '')
      .filter((line) => normalizedMemoryLine(line) !== '')
      .map(memoryLineHash),
  );
  const next = new Set<string>();
  if (after !== null) {
    for (const line of splitMemoryLines(after)) {
      if (normalizedMemoryLine(line) === '') continue;
      const hash = memoryLineHash(line);
      if (existing.has(hash)) next.add(hash);
      if (ownerWritten && (before === null || !beforeLines.has(hash))) next.add(hash);
    }
  }
  if (next.size === 0) delete manifest.paths[normalized];
  else manifest.paths[normalized] = [...next].sort();
  writeMemoryProtection(root, manifest);
}

export function copyProtectedLines(
  root: string,
  sourcePath: string,
  destinationPath: string,
  lines: readonly string[],
): void {
  const manifest = readMemoryProtection(root);
  const source = new Set(manifest.paths[normalizeMemoryDocumentPath(sourcePath)] ?? []);
  const destination = new Set(manifest.paths[normalizeMemoryDocumentPath(destinationPath)] ?? []);
  let changed = false;
  for (const line of lines) {
    if (normalizedMemoryLine(line) === '') continue;
    const hash = memoryLineHash(line);
    if (source.has(hash) && !destination.has(hash)) {
      destination.add(hash);
      changed = true;
    }
  }
  if (!changed) return;
  manifest.paths[normalizeMemoryDocumentPath(destinationPath)] = [...destination].sort();
  writeMemoryProtection(root, manifest);
}
