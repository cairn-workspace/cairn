import { lstatSync, readdirSync, rmdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, win32 } from 'node:path';

const UUID_DIR_PATTERN = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

function readEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  key: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (env === undefined) return undefined;
  if (platform === 'win32') {
    const upper = key.toUpperCase();
    for (const [k, v] of Object.entries(env)) {
      if (k.toUpperCase() === upper && typeof v === 'string' && v.trim() !== '') return v.trim();
    }
    return undefined;
  }
  const value = env[key];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

export function isAntigravityAgyCommand(command: string): boolean {
  return /^agy(?:\.exe|\.cmd)?$/i.test(basename(command));
}

export function resolveAntigravityBrainDir(
  env: Readonly<Record<string, string | undefined>> | undefined = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathJoin = platform === 'win32' ? win32.join : join;
  const geminiHome = readEnv(env, 'GEMINI_HOME', platform);
  if (geminiHome !== undefined) {
    return pathJoin(geminiHome, 'antigravity-cli', 'brain');
  }
  const home =
    (platform === 'win32'
      ? (readEnv(env, 'USERPROFILE', platform) ?? readEnv(env, 'HOME', platform))
      : (readEnv(env, 'HOME', platform) ?? readEnv(env, 'USERPROFILE', platform))) ?? homedir();
  return pathJoin(home, '.gemini', 'antigravity-cli', 'brain');
}

export function snapshotAntigravityBrainDirs(
  env: Readonly<Record<string, string | undefined>> | undefined = process.env,
  platform: NodeJS.Platform = process.platform,
): Set<string> {
  const brainDir = resolveAntigravityBrainDir(env, platform);
  const existing = new Set<string>();
  try {
    for (const name of readdirSync(brainDir)) {
      if (UUID_DIR_PATTERN.test(name)) existing.add(name);
    }
  } catch {
    // Missing or unreadable brain dir simply means nothing existed before the probe.
  }
  return existing;
}

/**
 * Removes newly created empty UUID directories left under `<geminiDir>/antigravity-cli/brain/`
 * by short-lived Antigravity ACP probes (`session/new`). Uses atomic `rmdirSync` so non-empty
 * directories or concurrent writes are never removed, and pre-existing entries stay untouched.
 */
export function cleanupNewEmptyAntigravityBrainDirs(
  env: Readonly<Record<string, string | undefined>> | undefined,
  before: ReadonlySet<string>,
  options: { readonly sessionId?: string; readonly platform?: NodeJS.Platform } = {},
): string[] {
  const platform = options.platform ?? process.platform;
  const pathJoin = platform === 'win32' ? win32.join : join;
  const brainDir = resolveAntigravityBrainDir(env, platform);
  const candidates = new Set<string>();
  try {
    for (const name of readdirSync(brainDir)) {
      if (UUID_DIR_PATTERN.test(name) && !before.has(name)) candidates.add(name);
    }
  } catch {
    return [];
  }
  if (
    options.sessionId !== undefined &&
    UUID_DIR_PATTERN.test(options.sessionId) &&
    !before.has(options.sessionId)
  ) {
    candidates.add(options.sessionId);
  }
  const removed: string[] = [];
  for (const name of candidates) {
    const full = pathJoin(brainDir, name);
    try {
      const stat = lstatSync(full);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (readdirSync(full).length > 0) continue;
      rmdirSync(full);
      removed.push(name);
    } catch {
      // Directory vanished or gained files concurrently; leave it alone.
    }
  }
  return removed;
}
