#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
export const DEFAULT_SOFT_LINES = 1200;
export const DEFAULT_MAX_LINES = 1200;

const SCAN_ROOTS = [
  'apps/server/src',
  'apps/daemon/src',
  'apps/nsh/src',
  'packages/shared/src',
  'packages/oar-runtime/src',
];

const SKIP_DIRS = new Set(['node_modules', '__tests__', 'test', 'generated', 'dist']);

export function countLines(text) {
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

function walkProdFiles(rootDir, dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walkProdFiles(rootDir, full, out);
    } else if (
      /\.(ts|tsx|rs|mjs)$/.test(entry.name) &&
      !/\.(test|spec|d)\.(ts|tsx|rs|mjs)$/.test(entry.name)
    ) {
      out.push(relative(rootDir, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

export function scanProdFiles(rootDir) {
  const files = [];
  for (const relRoot of SCAN_ROOTS) {
    walkProdFiles(rootDir, join(rootDir, relRoot), files);
  }
  return files.sort();
}

export function parseArgs(argv) {
  let rootDir = DEFAULT_ROOT;
  let maxLines = DEFAULT_MAX_LINES;
  let strict = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' || arg === '--max-lines') {
      const val = argv[i + 1];
      if (!val) throw new Error(`Missing value for ${arg}`);
      if (arg === '--root') rootDir = resolve(val);
      else {
        const parsed = Number(val);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new Error(`Invalid value for --max-lines: ${val}`);
        }
        maxLines = parsed;
      }
      i += 1;
    } else if (arg === '--strict') {
      strict = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { rootDir, maxLines, strict };
}

export function runFileLinesRatchet({
  rootDir = DEFAULT_ROOT,
  maxLines = DEFAULT_MAX_LINES,
  strict = false,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  const scannedFiles = scanProdFiles(rootDir);
  const counts = {};
  const overLimit = [];
  for (const file of scannedFiles) {
    const current = countLines(readFileSync(resolve(rootDir, file), 'utf8'));
    counts[file] = current;
    if (current > maxLines) {
      overLimit.push({ file, current, ceiling: maxLines });
    }
  }

  log(
    `[file-lines-ratchet] scanned ${scannedFiles.length} production files (advisory threshold ${maxLines}, over=${overLimit.length})`,
  );
  if (overLimit.length > 0 && !strict) {
    log(
      [
        `[file-lines-ratchet] WARN: ${overLimit.length} file(s) exceed ${maxLines} lines (advisory reminder):`,
        ...overLimit.map(
          ({ file, current, ceiling }) => `  - ${file}: ${current} lines > ${ceiling}`,
        ),
      ].join('\n'),
    );
    return { counts, exitCode: 0, overLimit };
  }
  if (overLimit.length > 0 && strict) {
    error(
      [
        `[file-lines-ratchet] FAIL: ${overLimit.length} file(s) exceeded --strict limit ${maxLines} (see AGENTS.md; re-run \`node scripts/gates/file-lines-ratchet.mjs\`):`,
        ...overLimit.map(
          ({ file, current, ceiling }) =>
            `  - ${file}: ${current} lines > ceiling ${ceiling} (+${current - ceiling})`,
        ),
      ].join('\n'),
    );
    return { counts, exitCode: 1, overLimit };
  }
  return { counts, exitCode: 0, overLimit: [] };
}

function cli(argv) {
  try {
    return runFileLinesRatchet(parseArgs(argv)).exitCode;
  } catch (err) {
    console.error(`[file-lines-ratchet] FAIL: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

function isExecutedDirectly() {
  const entry = process.argv[1];
  if (!entry || !existsSync(entry)) return false;
  return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
}

if (isExecutedDirectly()) {
  process.exitCode = cli(process.argv.slice(2));
}
