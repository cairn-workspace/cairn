#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '..');
const DEFAULT_MIN_FILES = 500;
const ZERO_SHA_RE = /^0+$/;

const LEGACY_FROZEN = new Set([
  'docs/lessons/README.md',
  'docs/lessons/ops-and-github.md',
  'docs/lessons/shell-and-git.md',
  'docs/lessons/testing-and-e2e.md',
]);

function runGit(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function splitNullPaths(output) {
  return output
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.replaceAll('\\', '/'));
}

export function parseArgs(argv, env = process.env) {
  let rootDir = DEFAULT_ROOT;
  const prepushBase = (env.PREPUSH_BASE_SHA ?? '').trim();
  let baseRef = prepushBase.length > 0 && !ZERO_SHA_RE.test(prepushBase) ? prepushBase : null;
  let minFiles = DEFAULT_MIN_FILES;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const val = argv[i + 1];
      if (!val) {
        throw new Error('Missing value for --root');
      }
      rootDir = resolve(val);
      i += 1;
    } else if (arg === '--base') {
      const val = argv[i + 1];
      if (!val) {
        throw new Error('Missing value for --base');
      }
      baseRef = val;
      i += 1;
    } else if (arg === '--min-files') {
      const val = argv[i + 1];
      const parsed = Number.parseInt(val ?? '', 10);
      if (!val || Number.isNaN(parsed) || parsed < 0) {
        throw new Error(`Invalid --min-files value: ${val ?? ''}`);
      }
      minFiles = parsed;
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { baseRef, minFiles, rootDir };
}

export function runLessonsFreezeGate({
  rootDir = DEFAULT_ROOT,
  baseRef = null,
  minFiles = DEFAULT_MIN_FILES,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const trackedFiles = splitNullPaths(runGit(rootDir, ['ls-files', '-z']));
  const trackedCount = trackedFiles.length;

  if (trackedCount < minFiles) {
    log(
      `[lessons-freeze-gate] scanned ${trackedCount} tracked repo files (min ${minFiles}); docs/lessons additions=0`,
    );
    error(
      `[lessons-freeze-gate] FAIL: only scanned ${trackedCount} tracked repo files (expected >= ${minFiles})`,
    );
    return { exitCode: 2, scannedFiles: trackedCount, violations: [] };
  }

  const violations = new Set();

  for (const rel of trackedFiles) {
    if (rel.startsWith('docs/lessons/') && !LEGACY_FROZEN.has(rel)) {
      violations.add(`${rel} (tracked outside frozen legacy set)`);
    }
  }

  const untracked = splitNullPaths(
    runGit(rootDir, ['ls-files', '--others', '--exclude-standard', '-z', '--', 'docs/lessons']),
  );
  for (const rel of untracked) {
    if (rel.startsWith('docs/lessons/')) {
      violations.add(`${rel} (untracked file in frozen docs/lessons/)`);
    }
  }

  const stagedAdded = splitNullPaths(
    runGit(rootDir, [
      'diff',
      '--cached',
      '--name-only',
      '--diff-filter=A',
      '-z',
      '--',
      'docs/lessons',
    ]),
  );
  for (const rel of stagedAdded) {
    violations.add(`${rel} (staged addition in frozen docs/lessons/)`);
  }

  const candidateBase = baseRef ?? 'origin/main';
  try {
    const ancestor = runGit(rootDir, ['merge-base', candidateBase, 'HEAD']).trim();
    const addedSinceBase = splitNullPaths(
      runGit(rootDir, [
        'diff',
        '--name-only',
        '--diff-filter=A',
        '-z',
        `${ancestor}...HEAD`,
        '--',
        'docs/lessons',
      ]),
    );
    for (const rel of addedSinceBase) {
      violations.add(`${rel} (added since ${candidateBase} in frozen docs/lessons/)`);
    }
  } catch {
    if (baseRef !== null) {
      error(`[lessons-freeze-gate] FAIL: unable to resolve merge-base with "${baseRef}"`);
      return { exitCode: 2, scannedFiles: trackedCount, violations: [] };
    }
  }

  log(
    `[lessons-freeze-gate] scanned ${trackedCount} tracked repo files (min ${minFiles}); docs/lessons additions=${violations.size}`,
  );

  if (violations.size > 0) {
    const list = [...violations].sort();
    error(
      [
        '[lessons-freeze-gate] FAIL: docs/lessons/ is frozen; new files are forbidden:',
        ...list.map((item) => `  - ${item}`),
      ].join('\n'),
    );
    return { exitCode: 1, scannedFiles: trackedCount, violations: list };
  }

  return { exitCode: 0, scannedFiles: trackedCount, violations: [] };
}

function cli(argv) {
  try {
    const options = parseArgs(argv);
    return runLessonsFreezeGate(options).exitCode;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[lessons-freeze-gate] FAIL: ${message}`);
    return 2;
  }
}

function isExecutedDirectly() {
  const entry = process.argv[1];
  if (!entry || !existsSync(entry)) {
    return false;
  }
  return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
}

if (isExecutedDirectly()) {
  process.exitCode = cli(process.argv.slice(2));
}
