import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const COLLAPSE_FILES_PER_DIR = 3;
export const INPUTS_FILE = join(HERE, 'ops-test-inputs.json');

export function readInputPrefixes(file = INPUTS_FILE) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

const ALWAYS_TRIGGERS =
  /^(scripts\/|\.github\/|packages\/shared\/merge-gate-paths\.json$|knip\.json$|package\.json$|pnpm-lock\.yaml$)/;

function matchesPrefix(path, prefix) {
  if (prefix.endsWith('/*')) {
    const dir = prefix.slice(0, -1);
    return path.startsWith(dir) && !path.slice(dir.length).includes('/');
  }
  return prefix.endsWith('/') ? path.startsWith(prefix) : path === prefix;
}

export function opsTestsNeeded(changedPaths, prefixes = readInputPrefixes()) {
  return changedPaths.some(
    (path) => ALWAYS_TRIGGERS.test(path) || prefixes.some((prefix) => matchesPrefix(path, prefix)),
  );
}

function isRepoDirectory(path) {
  try {
    return statSync(join(HERE, '../..', path)).isDirectory();
  } catch {
    return false;
  }
}

export function readTrace(traceDir) {
  const reads = [];
  for (const name of readdirSync(traceDir)) {
    if (!name.endsWith('.jsonl')) continue;
    for (const line of readFileSync(join(traceDir, name), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      const read = JSON.parse(line);
      reads.push({ ...read, directory: read.directory || isRepoDirectory(read.path) });
    }
  }
  return reads;
}

export function prefixOfRead({ path, directory }) {
  const segments = path.split('/');
  if (directory) {
    if (segments.length <= 2) return `${path}/*`;
    return `${segments.slice(0, 3).join('/')}/`;
  }
  return segments.length >= 4 ? `${segments.slice(0, 3).join('/')}/` : path;
}

export function uncoveredReads(reads, prefixes) {
  const uncovered = new Map();
  for (const read of reads) {
    const prefix = prefixOfRead(read);
    const probe = prefix.endsWith('/*') ? `${prefix.slice(0, -1)}x` : prefix;
    if (opsTestsNeeded([probe], prefixes)) continue;
    uncovered.set(`${read.test} ${prefix}`, { test: read.test, path: prefix });
  }
  return [...uncovered.values()];
}

export function prefixesFromReads(reads) {
  const exact = new Map();
  const all = new Set();
  for (const prefix of reads.map(prefixOfRead)) {
    if (prefix.endsWith('/') || prefix.endsWith('/*')) {
      all.add(prefix);
      continue;
    }
    const parent = dirname(prefix);
    if (!exact.has(parent)) exact.set(parent, new Set());
    exact.get(parent).add(prefix);
  }
  for (const [parent, files] of exact) {
    if (files.size > COLLAPSE_FILES_PER_DIR && parent !== '.') all.add(`${parent}/`);
    else for (const file of files) all.add(file);
  }
  return [...all]
    .filter(
      (prefix) =>
        ![...all].some(
          (other) => other !== prefix && other.endsWith('/') && prefix.startsWith(other),
        ),
    )
    .sort();
}

function main(argv) {
  const [mode, arg] = argv;
  if (mode === 'needed') {
    const changed = readFileSync(0, 'utf8').split('\n').filter(Boolean);
    console.log(opsTestsNeeded(changed) ? 'true' : 'false');
    return 0;
  }
  if (mode === 'check') {
    const bad = uncoveredReads(readTrace(resolve(arg)), readInputPrefixes());
    for (const { test, path } of bad) {
      console.error(
        `${test} reads ${path}, which the ops-tests change filter in scripts/testing/ops-test-inputs.json does not cover`,
      );
    }
    return bad.length === 0 ? 0 : 1;
  }
  if (mode === 'write') {
    const merged = prefixesFromReads(readTrace(resolve(arg)));
    writeFileSync(INPUTS_FILE, `${JSON.stringify(merged, null, 2)}\n`);
    return 0;
  }
  console.error('usage: ops-test-inputs.mjs needed | check <traceDir> | write <traceDir>');
  return 2;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  process.exitCode = main(process.argv.slice(2));
}
