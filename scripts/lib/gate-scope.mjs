import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';

const DEFAULT_REPO_ROOT = resolve(import.meta.dirname, '../..');

export function resolveRepoGateMin({
  targetDir = process.cwd(),
  repoRoot = DEFAULT_REPO_ROOT,
  envVar,
  repoMin,
  fixtureMin = 1,
  env = process.env,
}) {
  const raw = envVar ? env[envVar] : undefined;
  if (raw !== undefined && raw !== '') {
    const parsed = Number.parseInt(String(raw), 10);
    if (Number.isNaN(parsed) || parsed < 0) {
      throw new Error(`Invalid ${envVar} threshold: ${raw}`);
    }
    return parsed;
  }
  try {
    if (
      existsSync(targetDir) &&
      existsSync(repoRoot) &&
      existsSync(resolve(targetDir, 'pnpm-workspace.yaml')) &&
      realpathSync(resolve(targetDir)) === realpathSync(resolve(repoRoot))
    ) {
      return repoMin;
    }
  } catch {
    // Fall back to repoMin only if targetDir looks like the monorepo root.
    return existsSync(resolve(targetDir, 'pnpm-workspace.yaml')) ? repoMin : fixtureMin;
  }
  return fixtureMin;
}

export function evaluateGateScope(gateName, scannedCount, minCount, unit = 'objects') {
  const line = `[${gateName}] scanned ${scannedCount} ${unit} (min ${minCount})`;
  if (scannedCount < minCount) {
    return {
      ok: false,
      code: 2,
      line,
      error: `[${gateName}] scope self-check failed: only saw ${scannedCount} ${unit} (expected >= ${minCount}); refusing to report a clean result`,
    };
  }
  return {
    ok: true,
    code: 0,
    line,
    error: null,
  };
}

export function assertGateScope(gateName, scannedCount, minCount, unit = 'objects') {
  const res = evaluateGateScope(gateName, scannedCount, minCount, unit);
  console.log(res.line);
  if (!res.ok) {
    console.error(res.error);
    process.exit(res.code);
  }
  return res;
}

export const GATE_EXCLUDED_DIRS = Object.freeze(
  new Set(['node_modules', 'dist', 'build', '.claude']),
);

export const GATE_SKIP_DIRS = Object.freeze(
  new Set([
    ...GATE_EXCLUDED_DIRS,
    'coverage',
    'test-results',
    'playwright-report',
    '.vite',
    '.turbo',
    '.git',
  ]),
);

export const GATE_JS_TS_EXTENSIONS = Object.freeze(
  new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']),
);

export const GATE_CODE_AND_STYLE_EXTENSIONS = Object.freeze(
  new Set([...GATE_JS_TS_EXTENSIONS, '.css']),
);

export const GATE_JS_TS_EXT_RE = /\.(?:[cm]?[jt]sx?)$/;

export function isGateExcludedPath(relPath, excludedDirs = GATE_EXCLUDED_DIRS) {
  return relPath
    .replaceAll('\\', '/')
    .split('/')
    .some((segment) => excludedDirs.has(segment));
}
