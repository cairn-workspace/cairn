import {
  type BigIntStats,
  type Dirent,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  type Stats,
  statSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { claudeRuntime, runtimeDefaultHomeDir } from '@cairn/oar-runtime';
import { MAX_SKILL_FILE_BYTES, SKILL_ENTRY_FILE, WORKSPACE_MARKERS } from '@cairn/shared';
import { realpathOfNearest } from '@cairn/shared/realpath-nearest';
import { parseSkillFrontmatter } from '@cairn/shared/skill-frontmatter';
import { HttpError } from '../../lib/errors.js';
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

const MAX_SKILL_SCAN_CACHE_ENTRIES = 128;
const skillScanCache = new Map<string, CachedSkillScan>();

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
      } catch (err) {
        warnSkillsStatError('non-dir symlink stat failed', p, err);
      }
    }
    for (const p of cached.nonFileEntries) {
      try {
        if (statSync(p, { bigint: true }).isFile()) return false;
      } catch (err) {
        warnSkillsStatError('non-file entry stat failed', p, err);
      }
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
  } catch (err) {
    warnSkillsStatError('skills root stat failed', resolvedDir, err);
  }
  let withinStatRaw: BigIntStats | null = null;
  if (opts.within !== undefined && resolvedWithin !== resolvedDir) {
    try {
      const st = statSync(resolvedWithin, { bigint: true });
      if (st.isDirectory()) withinStatRaw = st;
    } catch (err) {
      warnSkillsStatError('skills within-bound stat failed', resolvedWithin, err);
    }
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
    if (name === '.archive' || name === '.history') continue;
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
  return [join(homedir(), WORKSPACE_MARKERS.agentsDir, 'skills'), join(claudeHome, 'skills')];
}

export type SkillOrigin = 'cairn' | 'project' | 'shared';

export interface DiscoveredSkill extends LocalSkill {
  origin: SkillOrigin;
  writable: boolean;
  root: string;
}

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
      dir: join(opts.workspaceDir, WORKSPACE_MARKERS.agentsDir, 'skills'),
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

export function assertCairnOwnsEntry(path: string): void {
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

function warnSkillsStatError(context: string, targetPath: string, err: unknown): void {
  const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
  if (code === 'ENOENT' || code === 'ENOTDIR') return;
  console.warn(`[skills-discovery] ${context}`, {
    path: targetPath,
    err: err instanceof Error ? err.message : String(err),
  });
}
