import {
  type BigIntStats,
  type Dirent,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import {
  isStatSafeToReuse,
  lruGet,
  lruSet,
  type StatFingerprint,
  statFingerprintMatches,
  statFingerprintOf,
} from './skill-fs-cache.js';
import { gitBlobSha, isOsMetadataFile, skillContentHash } from './skill-source-store.js';

interface CachedSkillHash {
  readonly rootStat: StatFingerprint;
  readonly subDirs: readonly { readonly path: string; readonly stat: StatFingerprint }[];
  readonly files: readonly { readonly path: string; readonly stat: StatFingerprint }[];
  readonly safeToReuse: boolean;
  readonly digest: string;
  readonly execKey: string;
}

const MAX_SKILL_HASH_CACHE_ENTRIES = 512;
const skillHashCache = new Map<string, CachedSkillHash>();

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
