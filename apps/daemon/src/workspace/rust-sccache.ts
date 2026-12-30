import { accessSync, constants, statSync } from 'node:fs';
import { posix as posixPath, win32 as win32Path } from 'node:path';
import { readEnvValue } from '@cairn/shared/shell-env';
import { resolveCairnHomeDir } from '../machine/paths.js';

export const DEFAULT_SCCACHE_CACHE_SIZE = '15G';
export const SCCACHE_DISABLE_ENV = 'CAIRN_DISABLE_SCCACHE';

export interface DetectSccacheOptions {
  readonly cairnHome?: string;
  readonly env?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly isExecutable?: (candidatePath: string) => boolean;
}

export interface ResolveRustSccacheEnvOptions {
  readonly cwd?: string;
  readonly cairnHome?: string;
  readonly baseEnv?: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>;
  readonly dispatchedEnv?: Readonly<Record<string, string | null | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly isFile?: (candidatePath: string) => boolean;
  readonly isExecutable?: (candidatePath: string) => boolean;
}

function joinForPlatform(platform: NodeJS.Platform, ...segments: string[]): string {
  return platform === 'win32' ? win32Path.join(...segments) : posixPath.join(...segments);
}

function defaultIsFile(candidatePath: string): boolean {
  try {
    return statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

function defaultIsExecutable(candidatePath: string, platform: NodeJS.Platform): boolean {
  try {
    if (!statSync(candidatePath).isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(candidatePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function readOptionalEnv(
  source: Readonly<Record<string, string | null | undefined>> | undefined,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (source === undefined) return undefined;
  const normalized: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(source)) {
    if (typeof v === 'string') normalized[k] = v;
  }
  return readEnvValue(normalized, key, platform);
}

function readNonEmptyEnv(
  dispatchedEnv: Readonly<Record<string, string | null | undefined>> | undefined,
  baseEnv: NodeJS.ProcessEnv | Readonly<Record<string, string | undefined>>,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  const fromDispatched = readOptionalEnv(dispatchedEnv, key, platform);
  if (typeof fromDispatched === 'string' && fromDispatched.trim() !== '') {
    return fromDispatched;
  }
  const fromBase = readEnvValue(baseEnv, key, platform);
  if (typeof fromBase === 'string' && fromBase.trim() !== '') {
    return fromBase;
  }
  return undefined;
}

export function resolveSccacheCacheDir(
  cairnHome: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return joinForPlatform(platform, cairnHome, 'cache', 'sccache');
}

export function detectSccacheBinary(options?: DetectSccacheOptions): string | undefined {
  try {
    const platform = options?.platform ?? process.platform;
    const env = options?.env ?? process.env;
    const binaryName = platform === 'win32' ? 'sccache.exe' : 'sccache';
    const checkExec =
      options?.isExecutable ?? ((candidate: string) => defaultIsExecutable(candidate, platform));
    const pathValue = readEnvValue(env, 'PATH', platform) ?? '';
    const delimiter = platform === 'win32' ? ';' : ':';
    for (const rawEntry of pathValue.split(delimiter)) {
      const entry =
        platform === 'win32' ? rawEntry.trim().replace(/^"(.*)"$/, '$1') : rawEntry.trim();
      if (entry === '') continue;
      const candidate = joinForPlatform(platform, entry, binaryName);
      if (checkExec(candidate)) return candidate;
    }
    const cairnHome = options?.cairnHome ?? resolveCairnHomeDir(env);
    const cairnBinCandidate = joinForPlatform(platform, cairnHome, 'bin', binaryName);
    if (checkExec(cairnBinCandidate)) return cairnBinCandidate;
    return undefined;
  } catch {
    return undefined;
  }
}

export function resolveRustSccacheEnv(
  options: ResolveRustSccacheEnvOptions,
): Readonly<Record<string, string>> {
  try {
    const cwd = options.cwd?.trim();
    if (!cwd) return {};
    const platform = options.platform ?? process.platform;
    const baseEnv = options.baseEnv ?? process.env;
    if (readNonEmptyEnv(options.dispatchedEnv, baseEnv, SCCACHE_DISABLE_ENV, platform) === '1') {
      return {};
    }
    if (readNonEmptyEnv(options.dispatchedEnv, baseEnv, 'RUSTC_WRAPPER', platform) !== undefined) {
      return {};
    }
    const checkFile = options.isFile ?? defaultIsFile;
    if (!checkFile(joinForPlatform(platform, cwd, 'Cargo.toml'))) return {};
    const cairnHome = options.cairnHome ?? resolveCairnHomeDir(baseEnv);
    const sccachePath = detectSccacheBinary({
      cairnHome,
      env: baseEnv,
      platform,
      ...(options.isExecutable !== undefined ? { isExecutable: options.isExecutable } : {}),
    });
    if (sccachePath === undefined) return {};
    const cacheDir =
      readNonEmptyEnv(options.dispatchedEnv, baseEnv, 'SCCACHE_DIR', platform) ??
      resolveSccacheCacheDir(cairnHome, platform);
    const cacheSize =
      readNonEmptyEnv(options.dispatchedEnv, baseEnv, 'SCCACHE_CACHE_SIZE', platform) ??
      DEFAULT_SCCACHE_CACHE_SIZE;
    return {
      RUSTC_WRAPPER: sccachePath,
      SCCACHE_DIR: cacheDir,
      SCCACHE_CACHE_SIZE: cacheSize,
    };
  } catch {
    return {};
  }
}
