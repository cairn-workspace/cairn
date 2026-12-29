import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(HERE, '..', '..');
export const DEFAULT_BASELINE_PATH = join(HERE, 'nsh-ui-ssot-baseline.json');

const SCAN_DIRS = ['apps/nsh/src/components', 'apps/nsh/src/features', 'apps/nsh/src/mobile'];
const SSOT_EXEMPT_PREFIX = 'apps/nsh/src/ui/';
const PATTERNS = [
  { name: 'role-alert', regex: /\brole\s*=\s*["']alert["']/g },
  { name: 'bg-status-error-soft', regex: /\bbg-status-error-soft\b/g },
];

function walkFiles(dirPath, out) {
  if (!existsSync(dirPath)) return;
  for (const entry of readdirSync(dirPath).sort()) {
    const fullPath = join(dirPath, entry);
    if (statSync(fullPath).isDirectory()) {
      walkFiles(fullPath, out);
    } else if (
      (entry.endsWith('.ts') || entry.endsWith('.tsx')) &&
      !entry.endsWith('.test.ts') &&
      !entry.endsWith('.test.tsx')
    ) {
      out.push(fullPath);
    }
  }
}

export function scanNshUiSsot(repoRoot = DEFAULT_REPO_ROOT) {
  const counts = {};
  const matches = [];
  const files = [];
  for (const relDir of SCAN_DIRS) {
    walkFiles(join(repoRoot, relDir), files);
  }
  for (const fullPath of files) {
    const relPath = relative(repoRoot, fullPath).replaceAll('\\', '/');
    if (relPath.startsWith(SSOT_EXEMPT_PREFIX)) continue;
    const lines = readFileSync(fullPath, 'utf8').split(/\r?\n/);
    let fileTotal = 0;
    for (let i = 0; i < lines.length; i += 1) {
      for (const pattern of PATTERNS) {
        const found = lines[i].match(pattern.regex);
        if (found) {
          fileTotal += found.length;
          matches.push({ file: relPath, line: i + 1, pattern: pattern.name, count: found.length });
        }
      }
    }
    if (fileTotal > 0) counts[relPath] = fileTotal;
  }
  const sortedCounts = Object.fromEntries(
    Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)),
  );
  return { counts: sortedCounts, matches };
}

export function checkNshUiSsot(repoRoot = DEFAULT_REPO_ROOT, baselineCounts = null) {
  const baseline =
    baselineCounts ??
    JSON.parse(readFileSync(join(repoRoot, 'scripts/gates/nsh-ui-ssot-baseline.json'), 'utf8'))
      .files ??
    {};
  const { counts, matches } = scanNshUiSsot(repoRoot);
  const violations = [];
  for (const [file, count] of Object.entries(counts)) {
    const allowed = baseline[file] ?? 0;
    if (count > allowed) {
      const fileMatches = matches.filter((m) => m.file === file);
      violations.push({
        file,
        count,
        allowed,
        lines: fileMatches.map((m) => `${m.line}:${m.pattern}`),
      });
    }
  }
  return { ok: violations.length === 0, counts, violations };
}

function main() {
  if (process.argv.slice(2).includes('--update-baseline')) {
    const { counts } = scanNshUiSsot(DEFAULT_REPO_ROOT);
    const payload = {
      schemaVersion: 1,
      description:
        'Ratchet baseline for ad-hoc role=alert and bg-status-error-soft banners outside apps/nsh/src/ui/. New occurrences are forbidden; use shared primitives such as InlineError from apps/nsh/src/ui/.',
      files: counts,
    };
    writeFileSync(DEFAULT_BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(`nsh-ui-ssot-gate: updated baseline with ${Object.keys(counts).length} files.`);
    return;
  }

  const result = checkNshUiSsot(DEFAULT_REPO_ROOT);
  if (!result.ok) {
    console.error(
      'nsh-ui-ssot-gate: FAIL — new ad-hoc error/alert banner pattern(s) detected outside apps/nsh/src/ui/.',
    );
    console.error(
      'Use shared UI primitives from apps/nsh/src/ui/ (such as InlineError) instead of hand-rolling role="alert" or bg-status-error-soft.',
    );
    for (const v of result.violations) {
      console.error(
        `  - ${v.file}: found ${v.count}, baseline allows ${v.allowed} (matches: ${v.lines.join(', ')})`,
      );
    }
    console.error(
      `[nsh-ui-ssot-gate] See apps/nsh/AGENTS.md; re-run \`node scripts/gates/nsh-ui-ssot-gate.mjs\``,
    );
    process.exit(1);
  }
  const totalTracked = Object.values(result.counts).reduce((a, b) => a + b, 0);
  console.log(
    `nsh-ui-ssot-gate: PASS (${Object.keys(result.counts).length} baseline files, ${totalTracked} grandfathered occurrences, 0 new violations).`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
