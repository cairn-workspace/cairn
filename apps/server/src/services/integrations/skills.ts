import {
  type BigIntStats,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  type Stats,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { claudeRuntime, runtimeDefaultHomeDir } from '@cairn/oar-runtime';
import {
  type CreateSkillBody,
  MAX_SKILL_DESCRIPTION_CHARS,
  MAX_SKILL_FILE_BYTES,
  MAX_SKILL_TOTAL_BYTES,
  SKILL_DIR_NAME_RE,
  SKILL_ENTRY_FILE,
  type SkillFileBody,
  type SkillRecord,
  skillRecordSchema,
} from '@cairn/shared';
import { realpathOfNearest } from '@cairn/shared/realpath-nearest';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { isCairnTrashPath, moveToTrash } from '@cairn/shared/trash';
import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { skillAudit, skillState } from '../../db/schema.js';
import { HttpError, NotFoundError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { samePathOrInside } from '../../lib/local-source.js';
import {
  isStatSafeToReuse,
  lruGet,
  lruSet,
  REFLEXION_ORIGIN_MARKER,
  type StatFingerprint,
  statFingerprintMatches,
  statFingerprintOf,
} from './skill-fs-cache.js';
import {
  gitBlobSha,
  isOsMetadataFile,
  moveSkillSourceSync,
  readSkillSource,
  removeSkillSource,
  skillContentHash,
} from './skill-source-store.js';

export interface LocalSkill {
  id: string;
  name: string;
  description: string | null;
  dirName: string;
  dir: string;
}

export interface ScannedLocalSkill extends LocalSkill {
  entryContentLength: number;
  entryTooLarge: boolean;
  isReflexion: boolean;
}

interface WatchedSkillDir {
  readonly dirPath: string;
  readonly isSymlink: boolean;
  readonly dirReal: string | null;
  readonly lstat: StatFingerprint;
  readonly targetStat: StatFingerprint | null;
  readonly entryPath: string | null;
  readonly entryIsSymlink: boolean;
  readonly entryReal: string | null;
  readonly entryStat: StatFingerprint | null;
}

interface CachedSkillScan {
  readonly resolvedDir: string;
  readonly resolvedWithin: string;
  readonly rootReal: string;
  readonly boundReal: string;
  readonly rootStat: StatFingerprint;
  readonly withinStat: StatFingerprint | null;
  readonly nonDirSymlinks: readonly string[];
  readonly nonFileEntries: readonly string[];
  readonly watchedDirs: readonly WatchedSkillDir[];
  readonly safeToReuse: boolean;
  readonly skills: readonly ScannedLocalSkill[];
}

interface CachedSkillHash {
  readonly rootStat: StatFingerprint;
  readonly subDirs: readonly { readonly path: string; readonly stat: StatFingerprint }[];
  readonly files: readonly { readonly path: string; readonly stat: StatFingerprint }[];
  readonly safeToReuse: boolean;
  readonly digest: string;
  readonly execKey: string;
}

const MAX_SKILL_SCAN_CACHE_ENTRIES = 128;
const skillScanCache = new Map<string, CachedSkillScan>();

const MAX_SKILL_HASH_CACHE_ENTRIES = 512;
const skillHashCache = new Map<string, CachedSkillHash>();

export function invalidateSkillScanCache(skillsDir?: string): void {
  if (skillsDir === undefined) {
    skillScanCache.clear();
    return;
  }
  const target = resolve(skillsDir);
  for (const [key, entry] of skillScanCache.entries()) {
    if (entry.resolvedDir === target || entry.resolvedWithin === target) {
      skillScanCache.delete(key);
    }
  }
}

export function invalidateSkillHashCache(skillDir?: string): void {
  if (skillDir === undefined) {
    skillHashCache.clear();
    return;
  }
  skillHashCache.delete(resolve(skillDir));
}

export function invalidateSkillHashCacheUnder(skillsDir: string): void {
  const root = resolve(skillsDir);
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  for (const key of skillHashCache.keys()) {
    if (key === root || key.startsWith(prefix)) {
      skillHashCache.delete(key);
    }
  }
}

function validateCachedSkillScan(cached: CachedSkillScan): boolean {
  if (!cached.safeToReuse) return false;
  try {
    const rootSt = statSync(cached.resolvedDir, { bigint: true });
    if (!rootSt.isDirectory() || !statFingerprintMatches(cached.rootStat, rootSt)) return false;
    if (realpathSync(cached.resolvedDir) !== cached.rootReal) return false;
    if (cached.withinStat !== null) {
      if (cached.resolvedWithin === '') return false;
      const withinSt = statSync(cached.resolvedWithin, { bigint: true });
      if (!withinSt.isDirectory() || !statFingerprintMatches(cached.withinStat, withinSt)) {
        return false;
      }
      if (realpathSync(cached.resolvedWithin) !== cached.boundReal) return false;
    }
    for (const p of cached.nonDirSymlinks) {
      try {
        if (statSync(p, { bigint: true }).isDirectory()) return false;
      } catch {}
    }
    for (const p of cached.nonFileEntries) {
      try {
        if (statSync(p, { bigint: true }).isFile()) return false;
      } catch {}
    }
    for (const w of cached.watchedDirs) {
      const lst = lstatSync(w.dirPath, { bigint: true });
      if (lst.isSymbolicLink() !== w.isSymlink || !statFingerprintMatches(w.lstat, lst)) {
        return false;
      }
      if (w.isSymlink) {
        const tst = statSync(w.dirPath, { bigint: true });
        if (
          !tst.isDirectory() ||
          w.targetStat === null ||
          !statFingerprintMatches(w.targetStat, tst)
        ) {
          return false;
        }
        if (w.dirReal === null || realpathSync(w.dirPath) !== w.dirReal) return false;
      } else if (!lst.isDirectory()) {
        return false;
      }
      if (w.entryPath !== null) {
        const elst = lstatSync(w.entryPath, { bigint: true });
        if (elst.isSymbolicLink() !== w.entryIsSymlink) return false;
        if (w.entryIsSymlink) {
          const est = statSync(w.entryPath, { bigint: true });
          if (
            !est.isFile() ||
            w.entryStat === null ||
            !statFingerprintMatches(w.entryStat, est) ||
            w.entryReal === null ||
            realpathSync(w.entryPath) !== w.entryReal
          ) {
            return false;
          }
        } else if (
          !elst.isFile() ||
          w.entryStat === null ||
          !statFingerprintMatches(w.entryStat, elst)
        ) {
          return false;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

function cloneLocalSkill(skill: ScannedLocalSkill, skillsDir: string): LocalSkill {
  return {
    id: skill.id,
    name: skill.name,
    description: skill.description,
    dirName: skill.dirName,
    dir: join(skillsDir, skill.dirName),
  };
}

function cloneScannedSkill(skill: ScannedLocalSkill, skillsDir: string): ScannedLocalSkill {
  return {
    ...skill,
    dir: join(skillsDir, skill.dirName),
  };
}

function scanSkillsRootInternal(
  skillsDir: string,
  opts: { within?: string; strict?: boolean } = {},
): readonly ScannedLocalSkill[] {
  const resolvedDir = resolve(skillsDir);
  const resolvedWithin = opts.within === undefined ? '' : resolve(opts.within);
  const cacheKey = `${resolvedDir}\0${resolvedWithin}`;
  const cached = lruGet(skillScanCache, cacheKey);
  if (cached !== undefined && validateCachedSkillScan(cached)) {
    return cached.skills;
  }
  skillScanCache.delete(cacheKey);
  const failed = (what: string, err: unknown): ScannedLocalSkill[] => {
    if (!opts.strict) return [];
    if ((err as NodeJS.ErrnoException | null)?.code === 'ENOENT') return [];
    throw new HttpError(500, `could not read the skills directory (${what}): ${String(err)}`);
  };
  const now = Date.now();
  let rootStatRaw: BigIntStats | null = null;
  try {
    const st = statSync(resolvedDir, { bigint: true });
    if (st.isDirectory()) rootStatRaw = st;
  } catch {}
  let withinStatRaw: BigIntStats | null = null;
  if (opts.within !== undefined && resolvedWithin !== resolvedDir) {
    try {
      const st = statSync(resolvedWithin, { bigint: true });
      if (st.isDirectory()) withinStatRaw = st;
    } catch {}
  }
  let entryNames: string[];
  try {
    entryNames = readdirSync(resolvedDir, { withFileTypes: true }).map((e) => e.name);
  } catch (err) {
    return failed(skillsDir, err);
  }
  let rootReal: string;
  try {
    rootReal = realpathSync(resolvedDir);
  } catch (err) {
    return failed(skillsDir, err);
  }
  let boundReal: string;
  if (opts.within === undefined || resolvedWithin === resolvedDir) {
    boundReal = rootReal;
  } else {
    try {
      boundReal = realpathSync(resolvedWithin);
    } catch (err) {
      return failed(opts.within, err);
    }
  }
  const dirNames: string[] = [];
  const linked = new Set<string>();
  const nonDirSymlinks: string[] = [];
  const nonFileEntries: string[] = [];
  const dirMetaByName = new Map<
    string,
    {
      dirPath: string;
      isSymlink: boolean;
      lstat: StatFingerprint;
      lstatRaw: BigIntStats;
      targetStat: StatFingerprint | null;
      targetStatRaw: BigIntStats | null;
    }
  >();
  for (const name of entryNames) {
    const entryFull = join(resolvedDir, name);
    let lst: BigIntStats;
    try {
      lst = lstatSync(entryFull, { bigint: true });
    } catch {
      continue;
    }
    const isSymlink = lst.isSymbolicLink();
    if (isSymlink) {
      let tst: BigIntStats;
      try {
        tst = statSync(entryFull, { bigint: true });
      } catch {
        nonDirSymlinks.push(entryFull);
        continue;
      }
      if (!tst.isDirectory()) {
        nonDirSymlinks.push(entryFull);
        continue;
      }
      linked.add(name);
      dirNames.push(name);
      dirMetaByName.set(name, {
        dirPath: entryFull,
        isSymlink: true,
        lstat: statFingerprintOf(lst),
        lstatRaw: lst,
        targetStat: statFingerprintOf(tst),
        targetStatRaw: tst,
      });
    } else if (lst.isDirectory()) {
      dirNames.push(name);
      dirMetaByName.set(name, {
        dirPath: entryFull,
        isSymlink: false,
        lstat: statFingerprintOf(lst),
        lstatRaw: lst,
        targetStat: null,
        targetStatRaw: null,
      });
    }
  }
  dirNames.sort((a, b) => {
    const byLink = (linked.has(a) ? 1 : 0) - (linked.has(b) ? 1 : 0);
    return byLink !== 0 ? byLink : a.localeCompare(b);
  });
  const out: ScannedLocalSkill[] = [];
  const watchedDirs: WatchedSkillDir[] = [];
  let allSafe =
    rootStatRaw !== null &&
    isStatSafeToReuse(rootStatRaw, now) &&
    (withinStatRaw === null || isStatSafeToReuse(withinStatRaw, now));
  const seenReal = new Set<string>();
  const seenId = new Set<string>();
  for (const dirName of dirNames) {
    const meta = dirMetaByName.get(dirName);
    if (meta === undefined) continue;
    if (!isStatSafeToReuse(meta.lstatRaw, now)) allSafe = false;
    if (meta.targetStatRaw !== null && !isStatSafeToReuse(meta.targetStatRaw, now)) {
      allSafe = false;
    }
    const dir = meta.dirPath;
    let dirReal: string | null = null;
    let entryPath: string | null = null;
    let entryIsSymlink = false;
    let entryReal: string | null = null;
    let entryStat: StatFingerprint | null = null;
    const recordWatched = () => {
      watchedDirs.push({
        dirPath: dir,
        isSymlink: meta.isSymlink,
        dirReal,
        lstat: meta.lstat,
        targetStat: meta.targetStat,
        entryPath,
        entryIsSymlink,
        entryReal,
        entryStat,
      });
    };
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      allSafe = false;
      recordWatched();
      continue;
    }
    dirReal = meta.isSymlink ? real : null;
    if (opts.within !== undefined && !samePathOrInside(real, boundReal)) {
      recordWatched();
      continue;
    }
    if (seenReal.has(real)) {
      recordWatched();
      continue;
    }
    let dirEntries: string[];
    try {
      dirEntries = readdirSync(dir);
    } catch {
      recordWatched();
      continue;
    }
    if (!dirEntries.includes(SKILL_ENTRY_FILE)) {
      recordWatched();
      continue;
    }
    const candidateEntryPath = join(dir, SKILL_ENTRY_FILE);
    let entryLstatRaw: BigIntStats;
    try {
      entryLstatRaw = lstatSync(candidateEntryPath, { bigint: true });
    } catch {
      nonFileEntries.push(candidateEntryPath);
      recordWatched();
      continue;
    }
    const candidateIsSymlink = entryLstatRaw.isSymbolicLink();
    let entryStatRaw: BigIntStats;
    if (candidateIsSymlink) {
      try {
        entryStatRaw = statSync(candidateEntryPath, { bigint: true });
      } catch {
        nonFileEntries.push(candidateEntryPath);
        recordWatched();
        continue;
      }
    } else {
      entryStatRaw = entryLstatRaw;
    }
    if (!entryStatRaw.isFile()) {
      nonFileEntries.push(candidateEntryPath);
      recordWatched();
      continue;
    }
    entryPath = candidateEntryPath;
    entryIsSymlink = candidateIsSymlink;
    entryStat = statFingerprintOf(entryStatRaw);
    if (!isStatSafeToReuse(entryLstatRaw, now)) allSafe = false;
    if (candidateIsSymlink && !isStatSafeToReuse(entryStatRaw, now)) allSafe = false;
    let resolvedEntryReal: string;
    let content: string;
    try {
      resolvedEntryReal = realpathSync(candidateEntryPath);
      entryReal = candidateIsSymlink ? resolvedEntryReal : null;
      if (opts.within !== undefined && !samePathOrInside(resolvedEntryReal, boundReal)) {
        recordWatched();
        continue;
      }
      content = readFileSync(resolvedEntryReal, 'utf8');
    } catch {
      allSafe = false;
      recordWatched();
      continue;
    }
    recordWatched();
    seenReal.add(real);
    const fm = parseSkillFrontmatter(content);
    const id = fm.name ?? dirName;
    if (seenId.has(id)) continue;
    seenId.add(id);
    const entryInsideSkill = resolvedEntryReal === real || resolvedEntryReal.startsWith(real + sep);
    const entryTooLarge = entryInsideSkill && entryStatRaw.size > BigInt(MAX_SKILL_FILE_BYTES);
    const entryContentLength = entryInsideSkill && !entryTooLarge ? content.length : 0;
    const isReflexion = content.includes(REFLEXION_ORIGIN_MARKER);
    out.push({
      id,
      name: id,
      description: fm.description ?? null,
      dirName,
      dir,
      entryContentLength,
      entryTooLarge,
      isReflexion,
    });
  }
  if (
    rootStatRaw !== null &&
    (opts.within === undefined || resolvedWithin === resolvedDir || withinStatRaw !== null)
  ) {
    lruSet(
      skillScanCache,
      cacheKey,
      {
        resolvedDir,
        resolvedWithin,
        rootReal,
        boundReal,
        rootStat: statFingerprintOf(rootStatRaw),
        withinStat: withinStatRaw === null ? null : statFingerprintOf(withinStatRaw),
        nonDirSymlinks,
        nonFileEntries,
        watchedDirs,
        safeToReuse: allSafe,
        skills: out,
      },
      MAX_SKILL_SCAN_CACHE_ENTRIES,
    );
  }
  return out;
}

export function scanLocalSkillsWithMeta(
  skillsDir: string,
  opts: { strict?: boolean } = {},
): ScannedLocalSkill[] {
  return scanSkillsRootInternal(skillsDir, { within: skillsDir, strict: opts.strict })
    .map((skill) => cloneScannedSkill(skill, skillsDir))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function scanLocalSkills(skillsDir: string, opts: { strict?: boolean } = {}): LocalSkill[] {
  return scanSkillsRootInternal(skillsDir, { within: skillsDir, strict: opts.strict })
    .map((skill) => cloneLocalSkill(skill, skillsDir))
    .sort((a, b) => a.id.localeCompare(b.id));
}

export function scanSkillsRoot(
  skillsDir: string,
  opts: { within?: string; strict?: boolean } = {},
): LocalSkill[] {
  return scanSkillsRootInternal(skillsDir, opts).map((skill) => cloneLocalSkill(skill, skillsDir));
}

export function sharedAgentSkillRoots(): [agents: string, claude: string] {
  const claudeHome = runtimeDefaultHomeDir(claudeRuntime);
  if (!claudeHome) {
    throw new Error('claudeRuntime credentials store missing defaultDirectory');
  }
  return [join(homedir(), '.agents', 'skills'), join(claudeHome, 'skills')];
}

export type SkillOrigin = 'cairn' | 'project' | 'shared';

export interface DiscoveredSkill extends LocalSkill {
  origin: SkillOrigin;
  writable: boolean;
  root: string;
}

/**
 * Discover skills in priority order: Cairn managed skillsDir, project `.agents/skills`,
 * and shared `~/.agents/skills` + `~/.claude/skills` compatibility roots.
 */
export function discoverAgentSkills(opts: {
  skillsDir?: string;
  workspaceDir?: string;
  sharedRoots?: readonly string[];
  strict?: boolean;
}): DiscoveredSkill[] {
  const roots: { dir: string; origin: SkillOrigin; writable: boolean }[] = [];
  if (opts.skillsDir) roots.push({ dir: opts.skillsDir, origin: 'cairn', writable: true });
  if (opts.workspaceDir) {
    roots.push({
      dir: join(opts.workspaceDir, '.agents', 'skills'),
      origin: 'project',
      writable: false,
    });
  }
  for (const dir of opts.sharedRoots ?? sharedAgentSkillRoots()) {
    roots.push({ dir, origin: 'shared', writable: false });
  }
  const seen = new Set<string>();
  const out: DiscoveredSkill[] = [];
  for (const root of roots) {
    for (const skill of scanSkillsRoot(root.dir, { within: root.dir, strict: opts.strict })) {
      if (seen.has(skill.id)) continue;
      seen.add(skill.id);
      out.push({ ...skill, origin: root.origin, writable: root.writable, root: root.dir });
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export { realpathOfNearest };

export function pathsOverlap(a: string, b: string): boolean {
  try {
    const ra = realpathOfNearest(a, { onLoop: 'throw' });
    const rb = realpathOfNearest(b, { onLoop: 'throw' });
    return samePathOrInside(ra, rb) || samePathOrInside(rb, ra);
  } catch {
    return true;
  }
}

function isInsideSharedSkillRoot(path: string): boolean {
  try {
    const target = realpathOfNearest(path, { onLoop: 'throw' });
    return sharedAgentSkillRoots().some((root) =>
      samePathOrInside(target, realpathOfNearest(root)),
    );
  } catch {
    return true;
  }
}

function assertCairnOwnsEntry(path: string): void {
  const parent = realpathOfNearest(dirname(path));
  const shared = sharedAgentSkillRoots().some((root) =>
    samePathOrInside(parent, realpathOfNearest(root)),
  );
  if (shared) {
    throw new HttpError(
      409,
      `refusing to delete ${path}: it lives in a skills directory that other agent tools share (~/.agents/skills or ~/.claude/skills), which Cairn only reads`,
    );
  }
}

export function assertCairnWritable(path: string): void {
  if (isInsideSharedSkillRoot(path)) {
    throw new HttpError(
      409,
      `refusing to write ${path}: it is inside a skills directory that other agent tools share (~/.agents/skills or ~/.claude/skills), which Cairn only reads; point CAIRN_SKILLS_DIR at a Cairn-owned directory`,
    );
  }
}

export function resolveLocalSkill(
  skillsDir: string,
  id: string,
): { skill: LocalSkill; dir: string } | null {
  if (id === '' || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) {
    return null;
  }
  const skill = scanLocalSkills(skillsDir).find((s) => s.id === id);
  if (!skill) return null;
  return { skill, dir: skill.dir };
}

export function listSkillFiles(skillDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        out.push(relative(skillDir, full).split(sep).join('/'));
      }
    }
  };
  walk(skillDir);
  return out.sort((a, b) => a.localeCompare(b));
}

function resolveSkillFileReal(skillDir: string, fileName: string): string | null {
  let root: string;
  try {
    root = realpathSync(resolve(skillDir));
  } catch {
    return null;
  }
  const target = resolve(root, fileName);
  if (target !== root && !target.startsWith(root + sep)) return null;
  if (target === root) return null;
  let real: string;
  let st: Stats;
  try {
    real = realpathSync(target);
    st = statSync(real);
  } catch {
    return null;
  }
  if (real !== root && !real.startsWith(root + sep)) return null;
  if (!st.isFile()) return null;
  return real;
}

export function readSkillFile(skillDir: string, fileName: string): string | null {
  const real = resolveSkillFileReal(skillDir, fileName);
  if (real === null) return null;
  const st = statSync(real);
  if (st.size > MAX_SKILL_FILE_BYTES) {
    throw new HttpError(
      400,
      `skill file too large: ${fileName} is ${st.size} bytes (limit ${MAX_SKILL_FILE_BYTES})`,
    );
  }
  return readFileSync(real, 'utf8');
}

function validateCachedSkillHash(resolvedSkillDir: string, cached: CachedSkillHash): boolean {
  if (!cached.safeToReuse) return false;
  try {
    const root = statSync(resolvedSkillDir, { bigint: true });
    if (!root.isDirectory() || !statFingerprintMatches(cached.rootStat, root)) return false;
    for (const d of cached.subDirs) {
      const st = lstatSync(d.path, { bigint: true });
      if (st.isSymbolicLink() || !st.isDirectory() || !statFingerprintMatches(d.stat, st)) {
        return false;
      }
    }
    for (const f of cached.files) {
      const st = lstatSync(f.path, { bigint: true });
      if (st.isSymbolicLink() || !st.isFile() || !statFingerprintMatches(f.stat, st)) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function isGitMetaRelPath(relPath: string): boolean {
  return relPath === '.git' || relPath.startsWith('.git/') || relPath.includes('/.git/');
}

export function hashSkillDirForSync(skillDir: string): { digest: string; execKey: string } {
  const key = resolve(skillDir);
  const cached = lruGet(skillHashCache, key);
  if (cached !== undefined && validateCachedSkillHash(key, cached)) {
    return { digest: cached.digest, execKey: cached.execKey };
  }
  skillHashCache.delete(key);
  const now = Date.now();
  let rootStat: BigIntStats;
  let rootReal: string;
  try {
    rootStat = statSync(key, { bigint: true });
    if (!rootStat.isDirectory()) return { digest: skillContentHash([]), execKey: '' };
    rootReal = realpathSync(key);
  } catch {
    return { digest: skillContentHash([]), execKey: '' };
  }
  const subDirs: { path: string; stat: StatFingerprint }[] = [];
  const files: { path: string; stat: StatFingerprint }[] = [];
  const entries: { path: string; blobSha: string }[] = [];
  const executablePaths: string[] = [];
  let allSafe = isStatSafeToReuse(rootStat, now);
  let torn = false;
  const walk = (dir: string): void => {
    let dirents: Dirent[];
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      torn = true;
      return;
    }
    for (const entry of dirents) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        try {
          const dst = lstatSync(full, { bigint: true });
          if (dst.isSymbolicLink() || !dst.isDirectory()) {
            torn = true;
            continue;
          }
          subDirs.push({ path: full, stat: statFingerprintOf(dst) });
          if (!isStatSafeToReuse(dst, now)) allSafe = false;
          walk(full);
        } catch {
          torn = true;
        }
      } else if (entry.isFile()) {
        const rel = relative(rootReal, full).split(sep).join('/');
        if (isOsMetadataFile(rel)) continue;
        try {
          const fst = lstatSync(full, { bigint: true });
          if (fst.isSymbolicLink() || !fst.isFile()) {
            torn = true;
            continue;
          }
          const bytes = readFileSync(full);
          files.push({ path: full, stat: statFingerprintOf(fst) });
          if (!isStatSafeToReuse(fst, now)) allSafe = false;
          entries.push({ path: rel, blobSha: gitBlobSha(bytes) });
          if (
            process.platform !== 'win32' &&
            !isGitMetaRelPath(rel) &&
            (fst.mode & 0o111n) !== 0n
          ) {
            executablePaths.push(rel);
          }
        } catch {
          torn = true;
          entries.push({ path: rel, blobSha: gitBlobSha(Buffer.alloc(0)) });
        }
      }
    }
  };
  walk(rootReal);
  const digest = skillContentHash(entries);
  const execKey = executablePaths.sort().join('\0');
  if (!torn) {
    lruSet(
      skillHashCache,
      key,
      {
        rootStat: statFingerprintOf(rootStat),
        subDirs,
        files,
        safeToReuse: allSafe,
        digest,
        execKey,
      },
      MAX_SKILL_HASH_CACHE_ENTRIES,
    );
  }
  return { digest, execKey };
}

export function hashSkillDir(skillDir: string): string {
  return hashSkillDirForSync(skillDir).digest;
}

export interface SkillIntegrityResult {
  intact: boolean;
  currentSha256: string;
  status: 'intact' | 'Left alone';
}

/**
 * Verify a skill directory against a recorded SHA-256 content hash.
 * User-edited skills (hash mismatch) are reported as "Left alone" so automated flows never overwrite them.
 */
export function verifySkillIntegrity(
  skillDir: string,
  expectedSha256: string,
): SkillIntegrityResult {
  const currentSha256 = hashSkillDir(skillDir);
  const intact = currentSha256 === expectedSha256;
  return {
    intact,
    currentSha256,
    status: intact ? 'intact' : 'Left alone',
  };
}

export interface SkillAuditActor {
  type: 'member' | 'agent';
  id: string;
}

function assertSafeRelPath(path: string): void {
  if (
    path === '' ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  ) {
    throw new HttpError(
      400,
      `invalid files path ${JSON.stringify(path)}: expected a relative path inside the skill directory (posix separators, no . / .. segments)`,
    );
  }
}

function assertWriteFiles(files: SkillFileBody[]): number {
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    assertSafeRelPath(file.path);
    if (seen.has(file.path)) {
      throw new HttpError(400, `invalid body: duplicate file path ${file.path}`);
    }
    seen.add(file.path);
    const size = Buffer.byteLength(file.content, 'utf8');
    if (size > MAX_SKILL_FILE_BYTES) {
      throw new HttpError(
        400,
        `skill file too large: ${file.path} is ${size} bytes (limit ${MAX_SKILL_FILE_BYTES})`,
      );
    }
    total += size;
  }
  if (total > MAX_SKILL_TOTAL_BYTES) {
    throw new HttpError(
      400,
      `skill files too large: total ${total} bytes (limit ${MAX_SKILL_TOTAL_BYTES})`,
    );
  }
  return total;
}

function assertFrontmatterCoherence(
  entryContent: string,
  body: { name: string; description: string },
): { name: string; description: string } {
  const fm = parseSkillFrontmatter(entryContent);
  if (!fm.name) {
    throw new HttpError(
      400,
      'invalid SKILL.md frontmatter: name is required (non-empty YAML string scalar)',
    );
  }
  if (!fm.description) {
    throw new HttpError(
      400,
      'invalid SKILL.md frontmatter: description is required (non-empty YAML string scalar)',
    );
  }
  if (fm.description.length > MAX_SKILL_DESCRIPTION_CHARS) {
    throw new HttpError(
      400,
      `invalid SKILL.md frontmatter: description is ${fm.description.length} characters (limit ${MAX_SKILL_DESCRIPTION_CHARS})`,
    );
  }
  if (fm.name !== body.name) {
    throw new HttpError(
      400,
      `invalid body: name (body=${JSON.stringify(body.name)}, SKILL.md frontmatter=${JSON.stringify(fm.name)}) — SKILL.md frontmatter is the source of truth; they must match`,
    );
  }
  if (fm.description !== body.description) {
    throw new HttpError(
      400,
      `invalid body: description (body=${JSON.stringify(body.description)}, SKILL.md frontmatter=${JSON.stringify(fm.description)}) — SKILL.md frontmatter is the source of truth; they must match`,
    );
  }
  return { name: fm.name, description: fm.description };
}

function writeSkillFile(dir: string, file: SkillFileBody): void {
  const target = resolve(dir, file.path);
  if (target === dir || !target.startsWith(dir + sep)) {
    throw new HttpError(
      400,
      `invalid files path ${JSON.stringify(file.path)}: escapes the skill directory`,
    );
  }
  const segments = file.path.split('/');
  let cur = dir;
  for (const seg of segments.slice(0, -1)) {
    cur = join(cur, seg);
    let st: Stats;
    try {
      st = lstatSync(cur);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new HttpError(
        400,
        `refusing to write through symlink: ${file.path} (${seg} is a symlink)`,
      );
    }
    if (!st.isDirectory()) {
      throw new HttpError(
        400,
        `invalid files path ${file.path}: ${seg} exists and is not a directory`,
      );
    }
  }
  let st: Stats | undefined;
  try {
    st = lstatSync(target);
  } catch {
    st = undefined;
  }
  if (st) {
    if (st.isSymbolicLink()) {
      throw new HttpError(400, `refusing to write through symlink: ${file.path}`);
    }
    if (!st.isFile()) {
      throw new HttpError(400, `invalid files path ${file.path}: target exists and is not a file`);
    }
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, file.content);
}

function insertSkillAudit(
  db: Db,
  row: {
    skillId: string;
    actor: SkillAuditActor;
    action: 'create' | 'update' | 'delete';
    bytes: number;
    at?: number;
  },
): void {
  db.insert(skillAudit)
    .values({
      id: newRecordId(),
      skillId: row.skillId,
      actorType: row.actor.type,
      actorId: row.actor.id,
      action: row.action,
      bytes: row.bytes,
      createdAt: row.at ?? nowMs(),
    })
    .run();
}

export const SKILL_ARCHIVE_DIR = '.archive';

export function archivedSkillDirs(db: Db, skillsDir: string): Map<string, string> {
  return new Map(
    db
      .select({ skillId: skillState.skillId, archivedDir: skillState.archivedDir })
      .from(skillState)
      .where(isNotNull(skillState.archivedAt))
      .all()
      .flatMap((row) =>
        row.archivedDir !== null &&
        existsSync(join(skillsDir, SKILL_ARCHIVE_DIR, row.archivedDir, SKILL_ENTRY_FILE))
          ? [[row.skillId, row.archivedDir] as const]
          : [],
      ),
  );
}

function releaseSkillName(
  opts: { db: Db; skillsDir: string; actor: SkillAuditActor },
  name: string,
): void {
  if (archivedSkillDirs(opts.db, opts.skillsDir).has(name)) {
    throw new HttpError(
      409,
      `an archived skill named ${name} exists; restore it from Settings -> Skills -> Archived and edit it, or pick another name`,
    );
  }
  const left = opts.db
    .select({ archivedAt: skillState.archivedAt })
    .from(skillState)
    .where(eq(skillState.skillId, name))
    .get();
  if (left === undefined) return;
  if (left.archivedAt !== null) {
    insertSkillAudit(opts.db, {
      skillId: name,
      actor: opts.actor,
      action: 'delete',
      bytes: 0,
      at: left.archivedAt,
    });
  }
  opts.db.delete(skillState).where(eq(skillState.skillId, name)).run();
}

function moveSkillState(db: Db, from: string, to: string): void {
  const row = db.select().from(skillState).where(eq(skillState.skillId, from)).get();
  if (row === undefined) return;
  if (row.archivedAt === null) {
    db.update(skillState).set({ skillId: to }).where(eq(skillState.skillId, from)).run();
    return;
  }
  db.insert(skillState)
    .values({
      skillId: to,
      useCount: row.useCount,
      lastUsedAt: row.lastUsedAt,
      locked: row.locked,
      trackedSince: nowMs(),
    })
    .run();
}

export function assertAgentMayChangeSkill(db: Db, skillId: string): void {
  const locked =
    db
      .select({ locked: skillState.locked })
      .from(skillState)
      .where(eq(skillState.skillId, skillId))
      .get()?.locked === true;
  if (locked) {
    throw new HttpError(
      409,
      `skill ${skillId} is locked by the user, so agents cannot change it. Do not retry or recreate it under another name; tell the user the change you would make and let them edit or unlock it in Settings -> Skills.`,
    );
  }
}

export function assertSkillWriteWithinUserSkillsRoot(
  skillsDir: string,
  targetPath: string,
): string {
  const root = realpathOfNearest(skillsDir);
  const resolved = realpathOfNearest(targetPath);
  if (!samePathOrInside(resolved, root)) {
    throw new HttpError(400, 'online skill write must remain inside user-visible skills directory');
  }
  return resolved;
}

export function createLocalSkill(
  opts: { db: Db; skillsDir: string; teamId: string; actor: SkillAuditActor },
  body: CreateSkillBody,
): SkillRecord {
  if (!SKILL_DIR_NAME_RE.test(body.name)) {
    throw new HttpError(
      400,
      `invalid body.name: expected a directory-safe skill name (starts with a letter or digit; letters, digits, dot, dash, underscore; 64 chars max), got ${JSON.stringify(body.name)}`,
    );
  }
  const bytes = assertWriteFiles(body.files);
  const entry = body.files.find((f) => f.path === SKILL_ENTRY_FILE);
  if (!entry) {
    throw new HttpError(
      400,
      `invalid body: files must include ${SKILL_ENTRY_FILE} (the skill entry file)`,
    );
  }
  const truth = assertFrontmatterCoherence(entry.content, body);
  const dir = join(opts.skillsDir, body.name);
  assertCairnWritable(dir);
  if (lstatSync(dir, { throwIfNoEntry: false }) !== undefined) {
    throw new HttpError(409, `skill directory ${body.name} already exists`);
  }
  const clash = scanLocalSkills(opts.skillsDir).find((s) => s.id === body.name);
  if (clash) {
    throw new HttpError(409, `skill id ${body.name} already exists (directory ${clash.dirName})`);
  }
  assertSkillWriteWithinUserSkillsRoot(opts.skillsDir, dir);
  releaseSkillName(opts, body.name);
  try {
    for (const file of body.files) writeSkillFile(dir, file);
  } finally {
    invalidateSkillScanCache(opts.skillsDir);
    invalidateSkillHashCache(dir);
  }
  insertSkillAudit(opts.db, { skillId: truth.name, actor: opts.actor, action: 'create', bytes });
  return skillRecordSchema.parse({
    id: truth.name,
    teamId: opts.teamId,
    name: truth.name,
    description: truth.description,
  });
}

export function rollbackLocalSkillCreate(
  opts: { db: Db; skillsDir: string },
  skillId: string,
): void {
  const dir = join(opts.skillsDir, skillId);
  assertCairnWritable(dir);
  rmSync(dir, { recursive: true, force: true });
  invalidateSkillScanCache(opts.skillsDir);
  invalidateSkillHashCache(dir);
  const rows = opts.db
    .select()
    .from(skillAudit)
    .where(and(eq(skillAudit.skillId, skillId), eq(skillAudit.action, 'create')))
    .all();
  const latest = rows.reduce<(typeof rows)[number] | undefined>(
    (best, row) => (best === undefined || row.createdAt >= best.createdAt ? row : best),
    undefined,
  );
  if (latest) opts.db.delete(skillAudit).where(eq(skillAudit.id, latest.id)).run();
}

export function updateLocalSkill(
  opts: {
    db: Db;
    skillsDir: string;
    teamId: string;
    actor: SkillAuditActor;
    skillSourcesPath?: string;
  },
  skillId: string,
  body: CreateSkillBody,
): SkillRecord {
  const resolved = resolveLocalSkill(opts.skillsDir, skillId);
  if (!resolved) throw new NotFoundError(`skill ${skillId}`);
  if (opts.actor.type === 'agent') {
    assertAgentMayChangeSkill(opts.db, resolved.skill.id);
    if (opts.skillSourcesPath !== undefined) {
      const source = readSkillSource(opts.skillSourcesPath, resolved.skill.id);
      if (source?.installedHash !== undefined) {
        const integrity = verifySkillIntegrity(resolved.dir, source.installedHash);
        if (!integrity.intact) {
          throw new HttpError(
            409,
            `skill ${skillId} has local user edits (SHA-256 mismatch): ${integrity.status}`,
          );
        }
      }
    }
  }
  if (lstatSync(resolved.dir).isSymbolicLink()) {
    throw new HttpError(409, `skill ${skillId} is a symlink; edit it at its source`);
  }
  assertCairnWritable(resolved.dir);
  assertSkillWriteWithinUserSkillsRoot(opts.skillsDir, resolved.dir);
  const bytes = assertWriteFiles(body.files);
  const entry = body.files.find((f) => f.path === SKILL_ENTRY_FILE);
  let name: string;
  let description: string;
  if (entry) {
    const truth = assertFrontmatterCoherence(entry.content, body);
    name = truth.name;
    description = truth.description;
    if (name !== resolved.skill.id) {
      const clash = scanLocalSkills(opts.skillsDir).find(
        (s) => s.id === name && s.dirName !== resolved.skill.dirName,
      );
      if (clash) {
        throw new HttpError(409, `skill id ${name} already exists (directory ${clash.dirName})`);
      }
      releaseSkillName(opts, name);
    }
  } else {
    if (body.name !== resolved.skill.id) {
      throw new HttpError(
        400,
        `invalid body: name (body=${JSON.stringify(body.name)}) does not match skill ${JSON.stringify(resolved.skill.id)} — include SKILL.md to rename`,
      );
    }
    if (body.description !== resolved.skill.description) {
      throw new HttpError(
        400,
        `invalid body: description (body=${JSON.stringify(body.description)}) does not match the skill frontmatter — include SKILL.md to change it`,
      );
    }
    name = resolved.skill.id;
    description = resolved.skill.description ?? body.description;
  }
  try {
    for (const file of body.files) writeSkillFile(resolved.dir, file);
  } finally {
    invalidateSkillScanCache(opts.skillsDir);
    invalidateSkillHashCache(resolved.dir);
  }
  if (name !== resolved.skill.id) {
    moveSkillState(opts.db, resolved.skill.id, name);
    if (opts.skillSourcesPath !== undefined) {
      moveSkillSourceSync(opts.skillSourcesPath, resolved.skill.id, name);
    }
  }
  insertSkillAudit(opts.db, { skillId: name, actor: opts.actor, action: 'update', bytes });
  return skillRecordSchema.parse({
    id: name,
    teamId: opts.teamId,
    name,
    description,
  });
}

export interface DeleteSkillOpts {
  db: Db;
  skillsDir: string;
  skillSourcesPath: string;
  teamId: string;
  actor: SkillAuditActor;
  cairnHome?: string;
  trash?: (path: string) => string;
  logger?: { warn(fields: object, message: string): void };
}

export async function deleteLocalSkill(
  opts: DeleteSkillOpts,
  skillId: string,
): Promise<{ id: string; trashedTo: string; systemTrash: boolean }> {
  const resolved = resolveLocalSkill(opts.skillsDir, skillId);
  if (!resolved) throw new NotFoundError(`skill ${skillId}`);
  assertCairnOwnsEntry(resolved.dir);
  const bytes = listSkillFiles(resolved.dir).reduce(
    (total, file) =>
      total + (statSync(join(resolved.dir, file), { throwIfNoEntry: false })?.size ?? 0),
    0,
  );
  const trash = opts.trash ?? ((path: string) => moveToTrash(path, { cairnHome: opts.cairnHome }));
  let trashedTo: string;
  try {
    trashedTo = trash(resolved.dir);
  } catch (error) {
    throw new HttpError(
      500,
      `could not move skill ${skillId} to the Trash: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  invalidateSkillScanCache(opts.skillsDir);
  invalidateSkillHashCache(resolved.dir);
  try {
    await removeSkillSource(opts.skillSourcesPath, skillId);
  } catch (error) {
    opts.logger?.warn(
      { skillId, error },
      'skill delete: could not remove the import source record',
    );
  }
  insertSkillAudit(opts.db, { skillId, actor: opts.actor, action: 'delete', bytes });
  opts.db
    .delete(skillState)
    .where(and(eq(skillState.skillId, skillId), isNull(skillState.archivedAt)))
    .run();
  return {
    id: skillId,
    trashedTo,
    systemTrash: !isCairnTrashPath(trashedTo, { cairnHome: opts.cairnHome }),
  };
}

export interface SkillsSource {
  db: Db;
  skillsDir: string;
  dataDir?: string | undefined;
}

export interface TeamSkill extends LocalSkill {
  computerName?: string;
}

export interface ScannedTeamSkill extends ScannedLocalSkill {
  computerName?: string;
}

export function scanTeamSkills(deps: SkillsSource, opts: { strict?: boolean } = {}): TeamSkill[] {
  return scanLocalSkills(deps.skillsDir, opts);
}

export function scanTeamSkillsWithMeta(
  deps: SkillsSource,
  opts: { strict?: boolean } = {},
): ScannedTeamSkill[] {
  return scanLocalSkillsWithMeta(deps.skillsDir, opts);
}

export function resolveTeamSkill(
  deps: SkillsSource,
  id: string,
): { skill: TeamSkill; dir: string } | null {
  if (id === '' || id === '.' || id === '..' || id.includes('/') || id.includes('\\')) return null;
  const skill = scanTeamSkills(deps).find((s) => s.id === id);
  return skill === undefined ? null : { skill, dir: skill.dir };
}

export interface SkillDocument {
  id: string;
  name: string;
  description: string | null;
  path: string;
  content: string;
  files: string[];
}

export function filterKnownSkillIds(source: SkillsSource, ids: string[]): string[] {
  const known = new Set(scanTeamSkills(source).map((s) => s.id));
  return ids.filter((id) => known.has(id));
}
