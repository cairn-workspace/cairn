import { createHash } from 'node:crypto';
import {
  type BigIntStats,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import {
  isStatSafeToReuse,
  lruGet,
  lruSet,
  type StatFingerprint,
  statFingerprintMatches,
  statFingerprintOf,
} from './skill-fs-cache.js';

export type SkillSourceKind = 'localPath' | 'github';

export interface SkillSourceRecord {
  skillId: string;
  kind: SkillSourceKind;
  ref: string;
  importedAt: number;
  refreshedAt: number | null;
  teamId?: string;
  commit?: string;
  sourceHash?: string;
  installedHash?: string;
  latest?: SkillSourceLatest;
}

export interface SkillSourceLatest {
  hash: string;
  commit?: string;
  checkedAt: number;
}

export interface SkillContentEntry {
  path: string;
  blobSha: string;
}

export function gitBlobSha(bytes: Buffer): string {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

const OS_METADATA_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export function isOsMetadataFile(path: string): boolean {
  return OS_METADATA_FILES.has(basename(path));
}

export function skillContentHash(entries: SkillContentEntry[]): string {
  const hash = createHash('sha256');
  const counted = entries.filter((entry) => !OS_METADATA_FILES.has(basename(entry.path)));
  for (const entry of counted.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${entry.path}\0${entry.blobSha}\n`);
  }
  return hash.digest('hex');
}

interface SkillSourcesFile {
  version: 1;
  sources: Record<string, SkillSourceRecord>;
}

interface CachedSkillSourcesFile {
  readonly stat: StatFingerprint;
  readonly safeToReuse: boolean;
  readonly sources: Readonly<Record<string, SkillSourceRecord>>;
}

const MAX_SKILL_SOURCES_CACHE_ENTRIES = 128;
const skillSourcesCache = new Map<string, CachedSkillSourcesFile>();

export function invalidateSkillSourcesCache(path?: string): void {
  if (path === undefined) {
    skillSourcesCache.clear();
    return;
  }
  skillSourcesCache.delete(resolve(path));
}

function cloneSkillSourceRecord(record: SkillSourceRecord): SkillSourceRecord {
  return {
    ...record,
    ...(record.latest !== undefined ? { latest: { ...record.latest } } : {}),
  };
}

function createEmptySources(): Record<string, SkillSourceRecord> {
  return Object.create(null) as Record<string, SkillSourceRecord>;
}

function copyOwnSources(
  raw: Readonly<Record<string, SkillSourceRecord>>,
): Record<string, SkillSourceRecord> {
  const out = createEmptySources();
  for (const [skillId, record] of Object.entries(raw)) {
    out[skillId] = record;
  }
  return out;
}

function emptyFile(): SkillSourcesFile {
  return { version: 1, sources: createEmptySources() };
}

function parseSourcesRaw(raw: string): SkillSourcesFile | null {
  try {
    const parsed = JSON.parse(raw) as SkillSourcesFile;
    if (
      parsed.version !== 1 ||
      typeof parsed.sources !== 'object' ||
      parsed.sources === null ||
      Array.isArray(parsed.sources)
    ) {
      return null;
    }
    return { version: 1, sources: copyOwnSources(parsed.sources) };
  } catch {
    return null;
  }
}

function readFileRaw(path: string): SkillSourcesFile {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return emptyFile();
  }
  return parseSourcesRaw(raw) ?? emptyFile();
}

function readCachedSources(path: string): Readonly<Record<string, SkillSourceRecord>> {
  const key = resolve(path);
  let st: BigIntStats;
  try {
    st = statSync(key, { bigint: true });
  } catch {
    skillSourcesCache.delete(key);
    return createEmptySources();
  }
  const cached = lruGet(skillSourcesCache, key);
  if (cached?.safeToReuse && statFingerprintMatches(cached.stat, st)) {
    return cached.sources;
  }
  const now = Date.now();
  let raw: string;
  try {
    raw = readFileSync(key, 'utf8');
  } catch {
    skillSourcesCache.delete(key);
    return createEmptySources();
  }
  const parsed = parseSourcesRaw(raw);
  if (parsed === null) {
    skillSourcesCache.delete(key);
    return createEmptySources();
  }
  const entry: CachedSkillSourcesFile = {
    stat: statFingerprintOf(st),
    safeToReuse: isStatSafeToReuse(st, now),
    sources: parsed.sources,
  };
  lruSet(skillSourcesCache, key, entry, MAX_SKILL_SOURCES_CACHE_ENTRIES);
  return entry.sources;
}

let writeChain: Promise<void> = Promise.resolve();

function writeFileAtomic(path: string, file: SkillSourcesFile): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true });
  const tmp = `${path}.tmp-${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`);
  renameSync(tmp, path);
}

export function readSkillSource(path: string, skillId: string): SkillSourceRecord | null {
  const cached = readCachedSources(path);
  if (!Object.hasOwn(cached, skillId)) return null;
  const found = cached[skillId];
  return found === undefined ? null : cloneSkillSourceRecord(found);
}

export function readAllSkillSources(path: string): Record<string, SkillSourceRecord> {
  const cached = readCachedSources(path);
  const out = createEmptySources();
  for (const [skillId, record] of Object.entries(cached)) {
    out[skillId] = cloneSkillSourceRecord(record);
  }
  return out;
}

export function writeSkillSource(path: string, record: SkillSourceRecord): Promise<void> {
  const task = writeChain.then(() => {
    invalidateSkillSourcesCache(path);
    const file = readFileRaw(path);
    const sources = copyOwnSources(file.sources);
    sources[record.skillId] = record;
    try {
      writeFileAtomic(path, { version: 1, sources });
    } finally {
      invalidateSkillSourcesCache(path);
    }
  });
  writeChain = task.catch(() => {});
  return task;
}

export function removeSkillSource(path: string, skillId: string): Promise<void> {
  const task = writeChain.then(() => {
    invalidateSkillSourcesCache(path);
    const file = readFileRaw(path);
    if (!Object.hasOwn(file.sources, skillId)) return;
    const sources = copyOwnSources(file.sources);
    delete sources[skillId];
    try {
      writeFileAtomic(path, { version: 1, sources });
    } finally {
      invalidateSkillSourcesCache(path);
    }
  });
  writeChain = task.catch(() => {});
  return task;
}

export function moveSkillSourceSync(path: string, fromSkillId: string, toSkillId: string): boolean {
  if (fromSkillId === toSkillId) return false;
  invalidateSkillSourcesCache(path);
  const file = readFileRaw(path);
  if (!Object.hasOwn(file.sources, fromSkillId)) return false;
  const existing = file.sources[fromSkillId];
  if (existing === undefined) return false;
  const sources = copyOwnSources(file.sources);
  delete sources[fromSkillId];
  sources[toSkillId] = { ...cloneSkillSourceRecord(existing), skillId: toSkillId };
  try {
    writeFileAtomic(path, { version: 1, sources });
  } finally {
    invalidateSkillSourcesCache(path);
  }
  return true;
}
