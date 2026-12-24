#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_BASELINE_REL = 'scripts/gates/file-lines-baseline.json';
export const DEFAULT_SOFT_LINES = 600;
export const DEFAULT_MAX_LINES = 800;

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
  let baselineArg = null;
  let updateBaseline = false;
  let maxLines = DEFAULT_MAX_LINES;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' || arg === '--baseline' || arg === '--max-lines') {
      const val = argv[i + 1];
      if (!val) throw new Error(`Missing value for ${arg}`);
      if (arg === '--root') rootDir = resolve(val);
      else if (arg === '--baseline') baselineArg = val;
      else {
        const parsed = Number(val);
        if (!Number.isSafeInteger(parsed) || parsed < 1) {
          throw new Error(`Invalid value for --max-lines: ${val}`);
        }
        maxLines = parsed;
      }
      i += 1;
    } else if (arg === '--update-baseline') {
      updateBaseline = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    baselinePath: resolve(rootDir, baselineArg ?? DEFAULT_BASELINE_REL),
    rootDir,
    updateBaseline,
    maxLines,
  };
}

function readBaseline(baselinePath) {
  if (!existsSync(baselinePath)) throw new Error(`baseline file not found at ${baselinePath}`);
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`baseline at ${baselinePath} must map file paths to line ceilings`);
  }
  const entries = Object.entries(parsed);
  for (const [file, ceiling] of entries) {
    if (!Number.isSafeInteger(ceiling) || ceiling < 0) {
      throw new Error(`baseline ceiling for ${file} must be a whole number of lines`);
    }
  }
  return entries;
}

export function runFileLinesRatchet({
  rootDir = DEFAULT_ROOT,
  baselinePath = resolve(rootDir, DEFAULT_BASELINE_REL),
  updateBaseline = false,
  maxLines = DEFAULT_MAX_LINES,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  let entries;
  try {
    entries = readBaseline(baselinePath);
  } catch (err) {
    error(`[file-lines-ratchet] FAIL: ${err instanceof Error ? err.message : String(err)}`);
    return { exitCode: 2 };
  }

  const missing = [];
  const counts = {};
  const baselineMap = new Map(entries);
  for (const [file] of entries) {
    const full = resolve(rootDir, file);
    if (!existsSync(full)) missing.push(file);
    else counts[file] = countLines(readFileSync(full, 'utf8'));
  }
  if (missing.length > 0 && !updateBaseline) {
    error(
      `[file-lines-ratchet] FAIL: the baseline names files that are gone; remove them from ${baselinePath}:\n${missing.map((file) => `  - ${file}`).join('\n')}`,
    );
    return { counts, exitCode: 2 };
  }

  const scannedFiles = scanProdFiles(rootDir);
  const newOverLimit = [];
  const softWarnings = [];
  const nextBaseline = {};
  for (const file of scannedFiles) {
    const current = countLines(readFileSync(resolve(rootDir, file), 'utf8'));
    counts[file] = current;
    if (current > maxLines) {
      if (baselineMap.has(file)) {
        nextBaseline[file] = Math.min(baselineMap.get(file), current);
      } else {
        newOverLimit.push({ file, current, ceiling: maxLines });
        nextBaseline[file] = current;
      }
    } else if (current > DEFAULT_SOFT_LINES) {
      softWarnings.push({ file, current });
    }
  }

  if (updateBaseline) {
    const sorted = Object.fromEntries(
      Object.entries(nextBaseline).sort(([a], [b]) => a.localeCompare(b)),
    );
    writeFileSync(baselinePath, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
    log(
      `[file-lines-ratchet] updated baseline at ${baselinePath} (${Object.keys(sorted).length} files > ${maxLines} lines)`,
    );
    return { counts: sorted, exitCode: 0 };
  }

  const grown = [];
  for (const [file, ceiling] of entries) {
    const current = counts[file];
    if (current > ceiling) grown.push({ ceiling, current, file });
    else if (current < ceiling) {
      log(`[file-lines-ratchet] ${file} shrank (${current}/${ceiling}); run --update-baseline`);
    }
  }
  for (const item of newOverLimit) grown.push(item);

  log(
    `[file-lines-ratchet] scanned ${scannedFiles.length} production files (soft ${DEFAULT_SOFT_LINES}, hard ${maxLines}, baselined ${entries.length})`,
  );
  if (softWarnings.length > 0) {
    log(
      [
        `[file-lines-ratchet] WARN: ${softWarnings.length} file(s) between ${DEFAULT_SOFT_LINES + 1}-${maxLines} lines (soft reminder):`,
        ...softWarnings.map(({ file, current }) => `  - ${file}: ${current} lines`),
      ].join('\n'),
    );
  }
  if (grown.length > 0) {
    error(
      [
        '[file-lines-ratchet] FAIL: file exceeded line ceiling; split new code into its own module:',
        ...grown.map(
          ({ ceiling, current, file }) =>
            `  - ${file}: ${current} lines > ceiling ${ceiling} (+${current - ceiling})`,
        ),
      ].join('\n'),
    );
    return { counts, exitCode: 1, grown };
  }
  return { counts, exitCode: 0 };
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
