#!/usr/bin/env node
// A hotspot file may only shrink: each file in the baseline has a line ceiling, a check fails when the file grows past
// it, and `--update-baseline` lowers the ceiling to the file's current size. Same mechanism as type-escape-ratchet.mjs;
// it runs on its own so its exit code says whether a hotspot grew. New code goes into its own module instead.
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_BASELINE_REL = 'scripts/gates/file-lines-baseline.json';

/** Lines as `wc -l` counts them for a file that ends with a newline, and the last line too when it does not. */
export function countLines(text) {
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

export function parseArgs(argv) {
  let rootDir = DEFAULT_ROOT;
  let baselineArg = null;
  let updateBaseline = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root' || arg === '--baseline') {
      const val = argv[i + 1];
      if (!val) throw new Error(`Missing value for ${arg}`);
      if (arg === '--root') rootDir = resolve(val);
      else baselineArg = val;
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
  };
}

function readBaseline(baselinePath) {
  if (!existsSync(baselinePath)) throw new Error(`baseline file not found at ${baselinePath}`);
  const parsed = JSON.parse(readFileSync(baselinePath, 'utf8'));
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`baseline at ${baselinePath} must map file paths to line ceilings`);
  }
  const entries = Object.entries(parsed);
  if (entries.length === 0) throw new Error(`baseline at ${baselinePath} names no file`);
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
  for (const [file] of entries) {
    const full = resolve(rootDir, file);
    if (!existsSync(full)) missing.push(file);
    else counts[file] = countLines(readFileSync(full, 'utf8'));
  }
  if (missing.length > 0) {
    error(
      `[file-lines-ratchet] FAIL: the baseline names files that are gone; remove them from ${baselinePath}:\n${missing.map((file) => `  - ${file}`).join('\n')}`,
    );
    return { counts, exitCode: 2 };
  }

  if (updateBaseline) {
    writeFileSync(baselinePath, `${JSON.stringify(counts, null, 2)}\n`, 'utf8');
    log(`[file-lines-ratchet] updated baseline at ${baselinePath}`);
    return { counts, exitCode: 0 };
  }

  const grown = [];
  for (const [file, ceiling] of entries) {
    const current = counts[file];
    log(`[file-lines-ratchet] ${file}: ${current} lines (ceiling ${ceiling})`);
    if (current > ceiling) grown.push({ ceiling, current, file });
    else if (current < ceiling) {
      log(`[file-lines-ratchet] ${file} shrank; run with --update-baseline to lower its ceiling`);
    }
  }
  if (grown.length > 0) {
    error(
      [
        '[file-lines-ratchet] FAIL: a hotspot file grew; put the new code in its own module:',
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
