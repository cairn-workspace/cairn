import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const DEBT_FILE = 'scripts/ops/quality/hygiene-debt.json';
const WINDOW_LINES = 12;
const WINDOW_MIN_CHARS = 240;

const SCAN_ROOTS = [
  'apps/server/src',
  'apps/daemon/src',
  'apps/nsh/src',
  'packages/shared/src',
  'packages/oar-runtime/src',
];

function sourceFiles(repoRoot) {
  return SCAN_ROOTS.flatMap((root) =>
    readdirSync(join(repoRoot, root), { recursive: true })
      .filter(
        (file) =>
          /\.tsx?$/.test(file) &&
          !/\.(?:test|spec|d)\.tsx?$/.test(file) &&
          !/(?:^|\/)(?:node_modules|__tests__|generated|dist)\//.test(file),
      )
      .map((file) => join(repoRoot, root, file)),
  );
}

function codeLines(source) {
  return source
    .replace(/^(?:import|export)\s(?:type\s)?[^;'"]*?from\s+['"][^'"]+['"];?$/gm, '')
    .split('\n')
    .map((line) =>
      line
        .replace(/\/\/.*$/, '')
        .replace(/\s+/g, ' ')
        .trim(),
    )
    .filter((line) => line && !/^(?:import |export type |\{|\}|\}\);|\);)$/.test(line));
}

export function clonesIn(repoRoot) {
  const windows = new Map();
  for (const file of sourceFiles(repoRoot)) {
    const lines = codeLines(readFileSync(file, 'utf8'));
    for (let i = 0; i + WINDOW_LINES <= lines.length; i++) {
      const key = lines.slice(i, i + WINDOW_LINES).join('\n');
      if (key.length < WINDOW_MIN_CHARS) continue;
      if (!windows.has(key)) windows.set(key, new Set());
      windows.get(key).add(relative(repoRoot, file));
    }
  }
  const clones = new Map();
  for (const files of windows.values()) {
    if (files.size < 2) continue;
    const id = [...files].sort().join(' + ');
    clones.set(id, (clones.get(id) ?? 0) + 1);
  }
  return clones;
}

export function unusedExportsIn(repoRoot) {
  const run = spawnSync('pnpm', ['exec', 'knip', '--production', '--reporter', 'json'], {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  const { issues } = JSON.parse(run.stdout);
  return new Map(
    issues
      .filter((issue) => issue.exports?.length)
      .map((issue) => [issue.file, issue.exports.map(({ name }) => name).sort()]),
  );
}

export function compareClones(found, listed) {
  const errors = [];
  const known = new Map(listed.map((entry) => [[...entry.files].sort().join(' + '), entry]));
  for (const [id, entry] of known) {
    if (!entry.reason || !/^p[0-2]$/.test(entry.priority))
      errors.push(`listed duplicate needs a reason and a priority (p0, p1 or p2): ${id}`);
    const windows = found.get(id) ?? 0;
    if (windows > entry.windows)
      errors.push(`more duplicated code than listed (${windows}, listed ${entry.windows}): ${id}`);
    if (windows < entry.windows)
      errors.push(`less duplicated code than listed, set "windows" to ${windows}: ${id}`);
  }
  for (const id of found.keys())
    if (!known.has(id)) errors.push(`new duplicated code, share it instead: ${id}`);
  return errors;
}

export function compareExports(found, listed) {
  const errors = [];
  for (const file of new Set([...found.keys(), ...Object.keys(listed)])) {
    const now = found.get(file) ?? [];
    const before = listed[file] ?? [];
    for (const name of now)
      if (!before.includes(name))
        errors.push(`new export that no production code uses: ${file}: ${name}`);
    for (const name of before)
      if (!now.includes(name))
        errors.push(`no longer unused, take it off the list: ${file}: ${name}`);
  }
  return errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const repoRoot = resolve(process.cwd());
  const debt = JSON.parse(readFileSync(join(repoRoot, DEBT_FILE), 'utf8'));
  const clones = clonesIn(repoRoot);
  const unused = unusedExportsIn(repoRoot);
  if (process.argv.includes('--prune')) {
    debt.clones = debt.clones.flatMap((entry) => {
      const windows = clones.get([...entry.files].sort().join(' + ')) ?? 0;
      return windows ? [{ ...entry, windows: Math.min(windows, entry.windows) }] : [];
    });
    debt.unusedExports = Object.fromEntries(
      Object.entries(debt.unusedExports)
        .map(([file, names]) => [file, names.filter((name) => unused.get(file)?.includes(name))])
        .filter(([, names]) => names.length),
    );
    writeFileSync(join(repoRoot, DEBT_FILE), `${JSON.stringify(debt, null, 2)}\n`);
    spawnSync('pnpm', ['exec', 'biome', 'format', '--write', DEBT_FILE], { cwd: repoRoot });
  }
  const errors = [
    ...compareClones(clones, debt.clones),
    ...compareExports(unused, debt.unusedExports),
  ];
  const total = [...unused.values()].flat().length;
  console.log(`[hygiene-ratchet] duplicates=${clones.size} unusedExports=${total}`);
  for (const error of errors) console.error(`FAIL: ${error}`);
  if (errors.length) {
    console.error(
      `Fixed something on the list? Run: node ${relative(repoRoot, process.argv[1])} --prune`,
    );
    process.exit(1);
  }
}
