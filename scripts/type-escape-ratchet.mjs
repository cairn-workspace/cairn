#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from '@swc/core';

// Ensure @swc/core does not fail with ERR_SWC_NATIVE_CACHE when ~/.cache or TMPDIR
// has a group-writable ancestor without the sticky bit.
if (!process.env.SWC_NATIVE_BINDING_CACHE && process.platform !== 'win32' && existsSync('/tmp')) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  process.env.SWC_NATIVE_BINDING_CACHE = `/tmp/cairn-swc-cache-${uid}`;
}
const { parseSync } = await import('@swc/core');

const DEFAULT_ROOT = resolve(import.meta.dirname, '..');
const DEFAULT_BASELINE_REL = 'scripts/type-escape-baseline.json';
const DEFAULT_MIN_FILES = 500;

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);

const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'build', '.claude']);
const ESCAPE_KEYS = ['asUnknownAs', 'asAny', 'biomeIgnore'];

// A biome-ignore is a comment, so the text is the escape. The two casts are code: a file whose text mentions them is
// parsed, and only `as` expressions count, never the same words in a comment, string, JSX text or test title.
const BIOME_IGNORE = /\bbiome-ignore\b/g;
const MENTIONS_CAST = /\bas\s+(?:any|unknown\s+as)\b/;

// `as` is TypeScript syntax, so in a JavaScript file the words can only be prose.
const TS_SYNTAX = { '.ts': false, '.mts': false, '.cts': false, '.tsx': true };

const isKeywordType = (node, kind) => node?.type === 'TsKeywordType' && node.kind === kind;

function unwrapParens(node) {
  let inner = node;
  while (inner?.type === 'ParenthesisExpression') inner = inner.expression;
  return inner;
}

function countCasts(relPath, text) {
  const counts = { asUnknownAs: 0, asAny: 0 };
  const tsx = TS_SYNTAX[extname(relPath)];
  if (tsx === undefined || !MENTIONS_CAST.test(text)) return counts;
  const visit = (node) => {
    if (Array.isArray(node)) {
      for (const child of node) visit(child);
      return;
    }
    if (node === null || typeof node !== 'object') return;
    if (node.type === 'TsAsExpression') {
      if (isKeywordType(node.typeAnnotation, 'any')) counts.asAny += 1;
      const inner = unwrapParens(node.expression);
      if (inner?.type === 'TsAsExpression' && isKeywordType(inner.typeAnnotation, 'unknown')) {
        counts.asUnknownAs += 1;
      }
    }
    for (const key in node) {
      if (key !== 'span') visit(node[key]);
    }
  };
  visit(parseSync(text, { syntax: 'typescript', tsx }));
  return counts;
}

function countEscapes(relPath, text) {
  return { ...countCasts(relPath, text), biomeIgnore: countMatches(text, BIOME_IGNORE) };
}

function isExcludedPath(relPath) {
  const segments = relPath.split('/');
  for (const segment of segments) {
    if (EXCLUDED_DIRS.has(segment)) {
      return true;
    }
  }
  if (relPath.startsWith('scripts/type-escape-ratchet') && relPath.endsWith('.mjs')) {
    return true;
  }
  return false;
}

function isIncludedSourceFile(rootDir, relPath) {
  if (!SOURCE_EXTENSIONS.has(extname(relPath))) {
    return false;
  }
  if (isExcludedPath(relPath)) {
    return false;
  }
  return existsSync(resolve(rootDir, relPath));
}

function listTrackedFiles(rootDir) {
  const output = execFileSync('git', ['ls-files', '-z'], {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return output
    .split('\0')
    .filter(Boolean)
    .map((entry) => entry.replaceAll('\\', '/'));
}

function countMatches(text, pattern) {
  const matches = text.match(pattern);
  return matches ? matches.length : 0;
}

export function parseArgs(argv) {
  let rootDir = DEFAULT_ROOT;
  let baselineArg = null;
  let minFiles = DEFAULT_MIN_FILES;
  let updateBaseline = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') {
      const val = argv[i + 1];
      if (!val) {
        throw new Error('Missing value for --root');
      }
      rootDir = resolve(val);
      i += 1;
    } else if (arg === '--baseline') {
      const val = argv[i + 1];
      if (!val) {
        throw new Error('Missing value for --baseline');
      }
      baselineArg = val;
      i += 1;
    } else if (arg === '--min-files') {
      const val = argv[i + 1];
      const parsed = Number.parseInt(val ?? '', 10);
      if (!val || Number.isNaN(parsed) || parsed < 0) {
        throw new Error(`Invalid --min-files value: ${val ?? ''}`);
      }
      minFiles = parsed;
      i += 1;
    } else if (arg === '--update-baseline') {
      updateBaseline = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const baselinePath = resolve(rootDir, baselineArg ?? DEFAULT_BASELINE_REL);
  return { baselinePath, minFiles, rootDir, updateBaseline };
}

export function runTypeEscapeRatchet({
  rootDir = DEFAULT_ROOT,
  baselinePath = resolve(rootDir, DEFAULT_BASELINE_REL),
  minFiles = DEFAULT_MIN_FILES,
  updateBaseline = false,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const trackedFiles = listTrackedFiles(rootDir);
  const sourceFiles = trackedFiles.filter((relPath) => isIncludedSourceFile(rootDir, relPath));

  const totals = {
    asUnknownAs: 0,
    asAny: 0,
    biomeIgnore: 0,
  };

  const perCategoryFiles = {
    asUnknownAs: [],
    asAny: [],
    biomeIgnore: [],
  };

  for (const relPath of sourceFiles) {
    const counts = countEscapes(relPath, readFileSync(resolve(rootDir, relPath), 'utf8'));
    for (const key of ESCAPE_KEYS) {
      const count = counts[key];
      if (count > 0) {
        totals[key] += count;
        perCategoryFiles[key].push({ count, file: relPath });
      }
    }
  }

  const scannedFiles = sourceFiles.length;
  log(
    `[type-escape-ratchet] scanned ${scannedFiles} source files (min ${minFiles}): asUnknownAs=${totals.asUnknownAs}, asAny=${totals.asAny}, biomeIgnore=${totals.biomeIgnore}`,
  );

  if (scannedFiles < minFiles) {
    error(
      `[type-escape-ratchet] FAIL: only scanned ${scannedFiles} files (expected >= ${minFiles})`,
    );
    return { counts: totals, exitCode: 2, scannedFiles };
  }

  if (updateBaseline) {
    mkdirSync(dirname(baselinePath), { recursive: true });
    writeFileSync(baselinePath, `${JSON.stringify(totals, null, 2)}\n`, 'utf8');
    log(`[type-escape-ratchet] updated baseline at ${baselinePath}`);
    return { counts: totals, exitCode: 0, scannedFiles };
  }

  if (!existsSync(baselinePath)) {
    error(
      `[type-escape-ratchet] FAIL: baseline file not found at ${baselinePath} (run with --update-baseline)`,
    );
    return { counts: totals, exitCode: 2, scannedFiles };
  }

  let baseline;
  try {
    baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    error(`[type-escape-ratchet] FAIL: invalid baseline JSON at ${baselinePath}: ${message}`);
    return { counts: totals, exitCode: 2, scannedFiles };
  }

  for (const key of ESCAPE_KEYS) {
    if (typeof baseline?.[key] !== 'number' || !Number.isFinite(baseline[key])) {
      error(`[type-escape-ratchet] FAIL: baseline missing numeric key "${key}" in ${baselinePath}`);
      return { counts: totals, exitCode: 2, scannedFiles };
    }
  }

  const regressions = [];
  for (const key of ESCAPE_KEYS) {
    if (totals[key] > baseline[key]) {
      const topFiles = [...perCategoryFiles[key]]
        .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
        .slice(0, 10);
      regressions.push({
        baseline: baseline[key],
        current: totals[key],
        delta: totals[key] - baseline[key],
        key,
        topFiles,
      });
    }
  }

  if (regressions.length > 0) {
    const lines = ['[type-escape-ratchet] FAIL: type-escape regression detected:'];
    for (const reg of regressions) {
      lines.push(`  - ${reg.key}: ${reg.current} > baseline ${reg.baseline} (+${reg.delta})`);
      for (const entry of reg.topFiles) {
        lines.push(`      ${entry.file} (${entry.count})`);
      }
    }
    error(lines.join('\n'));
    return { counts: totals, exitCode: 1, regressions, scannedFiles };
  }

  return { counts: totals, exitCode: 0, scannedFiles };
}

function cli(argv) {
  try {
    const options = parseArgs(argv);
    return runTypeEscapeRatchet(options).exitCode;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`[type-escape-ratchet] FAIL: ${message}`);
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
