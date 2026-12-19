import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEFAULT_MAX_UNUSED_EXPORTS = 90;
export const DEFAULT_MAX_CLONE_WINDOWS_12 = 41;
export const DEFAULT_MAX_CLONE_FILES = 14;

const SCAN_ROOTS = [
  'apps/server/src',
  'apps/daemon/src',
  'apps/web/src',
  'packages/shared/src',
  'packages/oar-runtime/src',
];

function walkSourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (['node_modules', '__tests__', 'generated', 'dist', 'components'].includes(entry))
        continue;
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx)$/.test(entry) && !/\.(test|spec|d)\.(ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

function normalizeCodeLines(src) {
  return src
    .split('\n')
    .map((line) =>
      line
        .replace(/\/\/.*$/, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => line && !/^(import |export type |export \{|\{|\}|\}\);|\);)$/.test(line));
}

export function scanCrossFileClones(repoRoot, windowSize = 12) {
  const files = [];
  for (const root of SCAN_ROOTS) {
    const dir = join(repoRoot, root);
    try {
      if (statSync(dir).isDirectory()) walkSourceFiles(dir, files);
    } catch {}
  }

  const windowMap = new Map();
  for (const file of files) {
    const rel = relative(repoRoot, file);
    const lines = normalizeCodeLines(readFileSync(file, 'utf8'));
    if (lines.length < windowSize) continue;
    for (let i = 0; i <= lines.length - windowSize; i++) {
      const key = lines.slice(i, i + windowSize).join('\n');
      if (key.length < 240) continue;
      let set = windowMap.get(key);
      if (!set) {
        set = new Set();
        windowMap.set(key, set);
      }
      set.add(rel);
    }
  }

  let cloneWindows = 0;
  const filesWithClones = new Set();
  for (const set of windowMap.values()) {
    if (set.size >= 2) {
      cloneWindows++;
      for (const f of set) filesWithClones.add(f);
    }
  }

  return {
    filesScanned: files.length,
    crossFileCloneWindows12: cloneWindows,
    filesWithCrossFileClones: filesWithClones.size,
  };
}

export function checkDuplicationRatchet(
  repoRoot,
  limits = {
    maxCloneWindows12: DEFAULT_MAX_CLONE_WINDOWS_12,
    maxCloneFiles: DEFAULT_MAX_CLONE_FILES,
  },
) {
  const metrics = scanCrossFileClones(repoRoot);
  const errors = [];
  if (metrics.crossFileCloneWindows12 > limits.maxCloneWindows12) {
    errors.push(
      `crossFileCloneWindows12=${metrics.crossFileCloneWindows12} exceeds ratchet ${limits.maxCloneWindows12}`,
    );
  }
  if (metrics.filesWithCrossFileClones > limits.maxCloneFiles) {
    errors.push(
      `filesWithCrossFileClones=${metrics.filesWithCrossFileClones} exceeds ratchet ${limits.maxCloneFiles}`,
    );
  }
  return { ok: errors.length === 0, errors, metrics };
}

export function checkKnipRatchet(repoRoot, maxUnusedExports = DEFAULT_MAX_UNUSED_EXPORTS) {
  const r = spawnSync('pnpm', ['exec', 'knip', '--production', '--reporter', 'json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (r.error) throw r.error;
  const parsed = JSON.parse(r.stdout || '{}');
  let unusedFiles = 0;
  let unusedExports = 0;
  for (const issue of parsed.issues ?? []) {
    if (Array.isArray(issue.files)) unusedFiles += issue.files.length;
    if (Array.isArray(issue.exports)) unusedExports += issue.exports.length;
  }
  const errors = [];
  if (unusedFiles > 0) errors.push(`knip unusedFiles=${unusedFiles} (expected 0)`);
  if (unusedExports > maxUnusedExports) {
    errors.push(`knip unusedExports=${unusedExports} exceeds ratchet ${maxUnusedExports}`);
  }
  return { ok: errors.length === 0, errors, unusedFiles, unusedExports };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const repoRoot = resolve(process.cwd());
  const dup = checkDuplicationRatchet(repoRoot);
  const skipKnip = process.argv.includes('--duplication-only');
  const knip = skipKnip
    ? { ok: true, errors: [], unusedFiles: 0, unusedExports: 0 }
    : checkKnipRatchet(repoRoot);
  const ok = dup.ok && knip.ok;
  console.log(
    `[hygiene-ratchet] clones=${dup.metrics.crossFileCloneWindows12}/${DEFAULT_MAX_CLONE_WINDOWS_12} files=${dup.metrics.filesWithCrossFileClones}/${DEFAULT_MAX_CLONE_FILES}` +
      (skipKnip
        ? ''
        : ` knipFiles=${knip.unusedFiles} knipExports=${knip.unusedExports}/${DEFAULT_MAX_UNUSED_EXPORTS}`),
  );
  if (!ok) {
    for (const err of [...dup.errors, ...knip.errors]) console.error(`FAIL: ${err}`);
    process.exit(1);
  }
}
