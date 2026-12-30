import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { compareVersions } from '../models/antigravity-local.js';
import { compareManagedVersions } from '../models/model-source.js';

export const FIRST_RUN_VERSION_PROBE_TIMEOUT_MS = 60_000;
export const ANTIGRAVITY_CLI_MIN_VERSION = '1.5.0';
export const ANTIGRAVITY_ACP_ARGS = ['acp', '--app-data-dir', 'antigravity-acp'] as const;

function unescapeProcMountPath(raw: string): string {
  return raw
    .replace(/\\040/g, ' ')
    .replace(/\\011/g, '\t')
    .replace(/\\012/g, '\n')
    .replace(/\\134/g, '\\');
}

function resolveNearestRealPath(targetPath: string): string {
  const abs = resolve(targetPath);
  let probe = abs;
  const suffix: string[] = [];
  while (!existsSync(probe)) {
    const parent = dirname(probe);
    if (parent === probe) break;
    suffix.unshift(probe.slice(parent === '/' ? 1 : parent.length + 1));
    probe = parent;
  }
  try {
    const real = realpathSync(probe);
    return suffix.length === 0 ? real : join(real, ...suffix);
  } catch {
    return abs;
  }
}

export function isLinuxNoexecMount(targetPath: string, mountsText?: string): boolean {
  let content = mountsText;
  if (content === undefined) {
    if (process.platform !== 'linux') return false;
    try {
      content = readFileSync('/proc/mounts', 'utf8');
    } catch {
      return false;
    }
  }
  const resolved =
    mountsText === undefined ? resolveNearestRealPath(targetPath) : resolve(targetPath);
  let bestLen = -1;
  let bestNoexec = false;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 4) continue;
    const mountPoint = unescapeProcMountPath(parts[1] ?? '');
    const options = (parts[3] ?? '').split(',');
    const matches =
      mountPoint === '/' || resolved === mountPoint || resolved.startsWith(`${mountPoint}/`);
    if (matches && mountPoint.length >= bestLen) {
      bestLen = mountPoint.length;
      bestNoexec = options.includes('noexec');
    }
  }
  return bestNoexec;
}

export function antigravityInstallRoot(
  cairnHome: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  mountsText?: string,
): string {
  const preferred = join(cairnHome, 'tools', 'antigravity');
  if (platform !== 'linux' || !isLinuxNoexecMount(preferred, mountsText)) {
    return preferred;
  }
  const xdgCache = env.XDG_CACHE_HOME?.trim();
  const home = env.HOME?.trim() || homedir();
  const cacheBase = xdgCache ? resolve(xdgCache) : join(home, '.cache');
  const relocated = join(cacheBase, 'cairn', 'tools', 'antigravity');
  return isLinuxNoexecMount(relocated, mountsText) ? preferred : relocated;
}

export function insidePath(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export interface VerifiedManagedBin {
  command: string;
  args: string[];
}

export function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function unsafeManagedVersion(version: string): boolean {
  return version === '' || /[/\\]/.test(version) || version.startsWith('.');
}

export function verifiedManagedBin(versionDir: string): VerifiedManagedBin | null {
  try {
    const marker = JSON.parse(readFileSync(join(versionDir, '.install-complete'), 'utf8')) as {
      binRelPath?: unknown;
      binSha256?: unknown;
      args?: unknown;
    };
    if (typeof marker.binRelPath !== 'string' || marker.binRelPath === '') return null;
    if (
      isAbsolute(marker.binRelPath) ||
      marker.binRelPath.startsWith('/') ||
      marker.binRelPath.startsWith('\\') ||
      marker.binRelPath.split(/[/\\]/).includes('..')
    ) {
      return null;
    }
    if (typeof marker.binSha256 !== 'string') return null;
    const command = join(versionDir, marker.binRelPath);
    if (!insidePath(realpathSync(versionDir), realpathSync(command))) return null;
    if (sha256File(command) !== marker.binSha256.toLowerCase()) return null;
    const args =
      Array.isArray(marker.args) && marker.args.every((arg) => typeof arg === 'string')
        ? marker.args
        : [];
    return { command, args };
  } catch {
    return null;
  }
}

export function verifiedManagedBins(
  versionsDir: string,
  versions: readonly string[],
): VerifiedManagedBin[] {
  return [...versions]
    .sort((a, b) => compareVersions(b, a))
    .flatMap((version) => {
      const found = verifiedManagedBin(join(versionsDir, version));
      return found === null ? [] : [found];
    });
}

export interface ActiveManagedBin extends VerifiedManagedBin {
  version: string;
  versionDir: string;
}

export function activeManagedBin(root: string): ActiveManagedBin | null {
  try {
    const pointer = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8')) as {
      version?: unknown;
    };
    if (typeof pointer.version === 'string' && !unsafeManagedVersion(pointer.version)) {
      const versionDir = join(root, 'versions', pointer.version);
      const found = verifiedManagedBin(versionDir);
      if (found !== null) return { ...found, version: pointer.version, versionDir };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn(
        `[managed-bin] failed to read current.json pointer: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  const versionsDir = join(root, 'versions');
  try {
    const versions = readdirSync(versionsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !unsafeManagedVersion(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => compareManagedVersions(b, a));
    for (const version of versions) {
      const versionDir = join(versionsDir, version);
      const found = verifiedManagedBin(versionDir);
      if (found !== null) return { ...found, version, versionDir };
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      console.warn('[managed-bin] failed to scan managed binary versions', {
        versionsDir,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return null;
}
