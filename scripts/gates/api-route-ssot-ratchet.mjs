import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_PATH = join(ROOT, 'scripts/gates/api-route-ssot-baseline.json');
const SCAN_DIRS = ['apps/nsh/src', 'packages/shared/src/node/task-cli'];
const SOURCE_EXT_RE = /\.(?:[cm]?ts|tsx|[cm]?js|jsx)$/;
const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', '.git', 'test', '__tests__']);

export function scanApiRouteLiterals(source) {
  const matches = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      const start = i + 1;
      i += 1;
      while (i < len) {
        if (source[i] === '\\') {
          i += 2;
          continue;
        }
        if (source[i] === quote) break;
        i += 1;
      }
      const literal = source.slice(start, i);
      if (literal.startsWith('/api/')) {
        matches.push(literal);
      }
      i += 1;
      continue;
    }

    i += 1;
  }

  return matches;
}

function walkFiles(dir, out) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name) && !entry.name.includes('.test.')) {
      out.push(full);
    }
  }
}

export function scanRepoApiRoutes(rootDir = ROOT) {
  const files = [];
  for (const relDir of SCAN_DIRS) {
    walkFiles(join(rootDir, relDir), files);
  }
  files.sort();
  const counts = {};
  for (const file of files) {
    const rel = relative(rootDir, file).replace(/\\/g, '/');
    const found = scanApiRouteLiterals(readFileSync(file, 'utf8'));
    if (found.length > 0) {
      counts[rel] = found.length;
    }
  }
  return counts;
}

export function evaluateRatchet(currentCounts, baselineCounts) {
  const violations = [];
  const shrunk = [];
  const allFiles = new Set([...Object.keys(currentCounts), ...Object.keys(baselineCounts)]);

  for (const file of [...allFiles].sort()) {
    const count = currentCounts[file] ?? 0;
    const ceiling = baselineCounts[file] ?? 0;
    if (count > ceiling) {
      violations.push({ file, count, ceiling });
    } else if (count < ceiling) {
      shrunk.push({ file, count, ceiling });
    }
  }

  return {
    ok: violations.length === 0,
    violations,
    shrunk,
  };
}

function runCli() {
  const args = new Set(process.argv.slice(2));
  const current = scanRepoApiRoutes(ROOT);
  const total = Object.values(current).reduce((sum, n) => sum + n, 0);

  if (args.has('--update-baseline')) {
    const payload = {
      schemaVersion: 1,
      scanDirs: SCAN_DIRS,
      totalHardcodedApiRoutes: total,
      files: current,
    };
    writeFileSync(BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(
      `[api-route-ssot-ratchet] updated baseline: ${Object.keys(current).length} files, ${total} hardcoded /api/ routes`,
    );
    return;
  }

  const baselineDoc = JSON.parse(readFileSync(BASELINE_PATH, 'utf8'));
  const result = evaluateRatchet(current, baselineDoc.files ?? {});

  if (args.has('--json')) {
    console.log(JSON.stringify({ total, files: current, ...result }, null, 2));
    if (!result.ok) process.exit(1);
    return;
  }

  for (const item of result.shrunk) {
    console.log(
      `[api-route-ssot-ratchet] ${item.file} shrank (${item.count}/${item.ceiling}); run --update-baseline`,
    );
  }

  console.log(
    `[api-route-ssot-ratchet] scanned ${Object.keys(current).length} files (${total} hardcoded /api/ routes)`,
  );

  if (!result.ok) {
    console.error(
      '[api-route-ssot-ratchet] FAIL: net-new hardcoded client /api/ route literal(s) detected; add to @cairn/shared/client-api instead:',
    );
    for (const v of result.violations) {
      console.error(`  - ${v.file}: ${v.count} > baseline ${v.ceiling} (+${v.count - v.ceiling})`);
    }
    console.error(
      'See docs/ops/verification-3-layer.md; re-run `node scripts/gates/api-route-ssot-ratchet.mjs`.',
    );
    process.exit(1);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runCli();
}
