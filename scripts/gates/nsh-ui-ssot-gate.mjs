import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(HERE, '..', '..');
export const DEFAULT_BASELINE_PATH = join(HERE, 'nsh-ui-ssot-baseline.json');
export const DEFAULT_MOTION_BASELINE_PATH = join(HERE, 'nsh-motion-baseline.json');

const SCAN_DIRS = ['apps/nsh/src/components', 'apps/nsh/src/features', 'apps/nsh/src/mobile'];
const MOTION_SCAN_DIRS = [
  'apps/nsh/src/components',
  'apps/nsh/src/features',
  'apps/nsh/src/mobile',
  'apps/nsh/src/store',
];
const SSOT_EXEMPT_PREFIX = 'apps/nsh/src/ui/';
const MOTION_EXEMPT_PATHS = new Set(['apps/nsh/src/lib/animate-layout.ts']);

const PATTERNS = [
  { name: 'role-alert', regex: /\brole\s*=\s*["']alert["']/g },
  { name: 'bg-status-error-soft', regex: /\bbg-status-error-soft\b/g },
];

// Zero-tolerance hard bans (no baseline allowed outside apps/nsh/src/ui/):
// 1. raw-inline-error: importing or rendering raw <InlineError ...> or removed <LoadErrorState ...> (use InlineErrorSlot)
// 2. conditional-error-mount: wrapping InlineErrorSlot / InlineActionFeedback / InlineError in <If> or ternary `? <...`
const RAW_INLINE_ERROR_RE =
  /<(?:InlineError|LoadErrorState)\b|\bimport\s*\{[^}]*\b(?:InlineError|LoadErrorState)\b(?!Slot)[^}]*\}/g;
const CONDITIONAL_ERROR_IF_RE =
  /<If\b[^>]*when\s*=\s*\{[^}]*(?:error|err\b|problem|failure|fault)[^}]*\}[^>]*>(?:(?!<\/If>)[\s\S]){0,240}<(?:InlineErrorSlot|InlineActionFeedback|InlineError)\b|<If\b[^>]*>\s*\{\s*\([^)]*\)\s*=>\s*(?:(?!<\/If>)[\s\S]){0,160}<(?:InlineErrorSlot|InlineActionFeedback|InlineError)\b/gi;
const CONDITIONAL_ERROR_TERNARY_RE =
  /\?\s*<(?:InlineErrorSlot|InlineActionFeedback|InlineError)\b/g;
const MOTION_CALL_RE = /\b(?:animateLayout|createMotion)\s*\(/g;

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

function lineNumberAt(text, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function scanNshUiSsot(repoRoot = DEFAULT_REPO_ROOT) {
  const counts = {};
  const matches = [];
  const files = [];
  const zeroToleranceViolations = [];
  for (const relDir of SCAN_DIRS) {
    walkFiles(join(repoRoot, relDir), files);
  }
  for (const fullPath of files) {
    const relPath = relative(repoRoot, fullPath).replaceAll('\\', '/');
    if (relPath.startsWith(SSOT_EXEMPT_PREFIX)) continue;
    const raw = readFileSync(fullPath, 'utf8');
    const lines = raw.split(/\r?\n/);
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

    for (const match of raw.matchAll(RAW_INLINE_ERROR_RE)) {
      zeroToleranceViolations.push({
        file: relPath,
        line: lineNumberAt(raw, match.index ?? 0),
        rule: 'raw-inline-error',
        detail:
          'use Reveal-backed InlineErrorSlot (0px idle height) instead of raw InlineError or removed LoadErrorState',
      });
    }
    for (const match of raw.matchAll(CONDITIONAL_ERROR_IF_RE)) {
      zeroToleranceViolations.push({
        file: relPath,
        line: lineNumberAt(raw, match.index ?? 0),
        rule: 'conditional-error-mount',
        detail:
          'do not wrap InlineErrorSlot/InlineActionFeedback in <If>; pass message/error directly so Reveal animates both open and close smoothly',
      });
    }
    for (const match of raw.matchAll(CONDITIONAL_ERROR_TERNARY_RE)) {
      zeroToleranceViolations.push({
        file: relPath,
        line: lineNumberAt(raw, match.index ?? 0),
        rule: 'conditional-error-mount',
        detail:
          'do not conditionally mount InlineErrorSlot/InlineActionFeedback via ternary; pass message/error directly so Reveal animates smoothly',
      });
    }
  }
  const sortedCounts = Object.fromEntries(
    Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)),
  );
  return { counts: sortedCounts, matches, zeroToleranceViolations };
}

export function scanNshAdHocMotion(repoRoot = DEFAULT_REPO_ROOT) {
  const counts = {};
  const files = [];
  for (const relDir of MOTION_SCAN_DIRS) {
    walkFiles(join(repoRoot, relDir), files);
  }
  for (const fullPath of files) {
    const relPath = relative(repoRoot, fullPath).replaceAll('\\', '/');
    if (relPath.startsWith(SSOT_EXEMPT_PREFIX) || MOTION_EXEMPT_PATHS.has(relPath)) continue;
    const raw = readFileSync(fullPath, 'utf8');
    const found = raw.match(MOTION_CALL_RE);
    if (found && found.length > 0) {
      counts[relPath] = found.length;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

export function checkNshUiSsot(
  repoRoot = DEFAULT_REPO_ROOT,
  baselineCounts = null,
  motionBaselineCounts = null,
) {
  const baseline =
    baselineCounts ??
    JSON.parse(readFileSync(join(repoRoot, 'scripts/gates/nsh-ui-ssot-baseline.json'), 'utf8'))
      .files ??
    {};
  const motionBaselinePath = join(repoRoot, 'scripts/gates/nsh-motion-baseline.json');
  const motionBaseline =
    motionBaselineCounts ??
    (existsSync(motionBaselinePath)
      ? (JSON.parse(readFileSync(motionBaselinePath, 'utf8')).files ?? {})
      : {});
  const { counts, matches, zeroToleranceViolations } = scanNshUiSsot(repoRoot);
  const motionCounts = scanNshAdHocMotion(repoRoot);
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
  const motionViolations = [];
  for (const [file, count] of Object.entries(motionCounts)) {
    const allowed = motionBaseline[file] ?? 0;
    if (count > allowed) {
      motionViolations.push({ file, count, allowed });
    }
  }
  return {
    ok:
      violations.length === 0 &&
      zeroToleranceViolations.length === 0 &&
      motionViolations.length === 0,
    counts,
    motionCounts,
    violations,
    zeroToleranceViolations,
    motionViolations,
  };
}

function main() {
  const args = process.argv.slice(2);
  if (args.includes('--update-baseline')) {
    const { counts } = scanNshUiSsot(DEFAULT_REPO_ROOT);
    const payload = {
      schemaVersion: 1,
      description:
        'Ratchet baseline for ad-hoc role=alert and bg-status-error-soft banners outside apps/nsh/src/ui/. New occurrences are forbidden; use shared primitives such as InlineErrorSlot from apps/nsh/src/ui/.',
      files: counts,
    };
    writeFileSync(DEFAULT_BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(`nsh-ui-ssot-gate: updated baseline with ${Object.keys(counts).length} files.`);
    return;
  }
  if (args.includes('--update-motion-baseline')) {
    const motionCounts = scanNshAdHocMotion(DEFAULT_REPO_ROOT);
    const payload = {
      schemaVersion: 1,
      description:
        'Ratchet baseline for animateLayout() / createMotion() calls outside apps/nsh/src/ui/ and apps/nsh/src/lib/animate-layout.ts. Net delta must be <= 0; use shared primitives (Reveal, InlineErrorSlot, PanelSlide) instead of ad-hoc motion.',
      files: motionCounts,
    };
    writeFileSync(DEFAULT_MOTION_BASELINE_PATH, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(
      `nsh-ui-ssot-gate: updated motion baseline with ${Object.keys(motionCounts).length} files.`,
    );
    return;
  }

  const result = checkNshUiSsot(DEFAULT_REPO_ROOT);
  if (!result.ok) {
    console.error('nsh-ui-ssot-gate: FAIL — predictable layout / UI SSOT violation(s) detected.');
    for (const v of result.violations) {
      console.error(
        `  - [ad-hoc-alert] ${v.file}: found ${v.count}, baseline allows ${v.allowed} (matches: ${v.lines.join(', ')})`,
      );
    }
    for (const v of result.zeroToleranceViolations) {
      console.error(`  - [${v.rule}] ${v.file}:${v.line}: ${v.detail}`);
    }
    for (const v of result.motionViolations) {
      console.error(
        `  - [ad-hoc-motion] ${v.file}: found ${v.count} animateLayout/createMotion call(s), baseline allows ${v.allowed} (use shared apps/nsh/src/ui/ primitives instead)`,
      );
    }
    console.error(
      `[nsh-ui-ssot-gate] Reuse shared primitives in apps/nsh/src/ui/, design tokens in apps/nsh/tokens.json, and canonical icons in apps/nsh/src/ui/icons.tsx instead of duplicating local UI controls or raw colors (see AGENTS.md; re-run \`node scripts/gates/nsh-ui-ssot-gate.mjs\`).`,
    );
    process.exit(1);
  }
  const totalTracked = Object.values(result.counts).reduce((a, b) => a + b, 0);
  const totalMotion = Object.values(result.motionCounts).reduce((a, b) => a + b, 0);
  console.log(
    `nsh-ui-ssot-gate: PASS (${Object.keys(result.counts).length} baseline alert files / ${totalTracked}, 0 raw-inline-error, 0 conditional-error-mount, ${totalMotion} grandfathered motion calls across ${Object.keys(result.motionCounts).length} files).`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
