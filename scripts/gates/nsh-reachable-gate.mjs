import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SOURCE_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '.nsh', 'native']);
const IMPORT_SPEC_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function toPosix(p) {
  return p.replaceAll('\\', '/');
}

function isProdSourceFile(rel) {
  if (!SOURCE_EXTS.some((ext) => rel.endsWith(ext))) return false;
  if (rel.endsWith('.d.ts') || rel.endsWith('.d.mts')) return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel)) return false;
  return true;
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function extractRelativeSpecifiers(src) {
  const cleaned = stripComments(src);
  const specs = [];
  for (const m of cleaned.matchAll(IMPORT_SPEC_RE)) {
    const spec = m[1] || m[2] || '';
    if (spec.startsWith('./') || spec.startsWith('../')) {
      specs.push(spec);
    }
  }
  return specs;
}

function resolveRelativeImport(fromAbs, spec, rootAbs) {
  const base = path.resolve(path.dirname(fromAbs), spec);
  const candidates = [base];
  for (const ext of SOURCE_EXTS) {
    candidates.push(`${base}${ext}`);
  }
  if (spec.endsWith('.js') || spec.endsWith('.mjs') || spec.endsWith('.jsx')) {
    const stripped = base.replace(/\.(?:m?js|jsx)$/, '');
    for (const ext of SOURCE_EXTS) {
      candidates.push(`${stripped}${ext}`);
    }
  }
  for (const ext of SOURCE_EXTS) {
    candidates.push(path.join(base, `index${ext}`));
  }
  for (const cand of candidates) {
    if (!cand.startsWith(rootAbs + path.sep)) continue;
    try {
      if (fs.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return null;
}

function walkNshSrc(dirAbs, rootAbs, out = []) {
  if (!fs.existsSync(dirAbs)) return out;
  for (const entry of fs.readdirSync(dirAbs)) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = path.join(dirAbs, entry);
    const st = fs.statSync(full);
    if (st.isDirectory()) {
      walkNshSrc(full, rootAbs, out);
    } else {
      const rel = toPosix(path.relative(rootAbs, full));
      if (isProdSourceFile(rel)) out.push(rel);
    }
  }
  return out;
}

const ENTRIES = ['apps/nsh/App.tsx', 'apps/nsh/SceneApp.tsx', 'apps/nsh/EvalSessionApp.tsx'];

export function collectReachableNshFiles(rootDir, entries = ENTRIES) {
  const rootAbs = path.resolve(rootDir);
  const visited = new Set();
  const queue = entries.map((rel) => path.join(rootAbs, rel)).filter((abs) => fs.existsSync(abs));
  while (queue.length > 0) {
    const cur = queue.pop();
    const rel = toPosix(path.relative(rootAbs, cur));
    if (visited.has(rel)) continue;
    visited.add(rel);
    const src = fs.readFileSync(cur, 'utf8');
    for (const spec of extractRelativeSpecifiers(src)) {
      const target = resolveRelativeImport(cur, spec, rootAbs);
      if (target) queue.push(target);
    }
  }
  return visited;
}

export function findUnreachableNshFiles(rootDir, entries = ENTRIES, srcRel = 'apps/nsh/src') {
  const rootAbs = path.resolve(rootDir);
  const reachable = collectReachableNshFiles(rootAbs, entries);
  const allSrc = walkNshSrc(path.join(rootAbs, srcRel), rootAbs).sort();
  return allSrc.filter((rel) => !reachable.has(rel));
}

export function evaluateReachabilityRatchet(unreachable, baseline) {
  const unreachableSet = new Set(unreachable);
  const baselineSet = new Set(baseline);
  const added = [...unreachableSet].filter((f) => !baselineSet.has(f)).sort();
  const stale = [...baselineSet].filter((f) => !unreachableSet.has(f)).sort();
  return { ok: added.length === 0 && stale.length === 0, added, stale };
}

function main() {
  const rootDir = path.resolve(import.meta.dirname, '../..');
  const baselinePath = path.join(rootDir, 'scripts/gates/nsh-reachable-baseline.json');
  const unreachable = findUnreachableNshFiles(rootDir);
  if (process.argv.includes('--print')) {
    console.log(JSON.stringify(unreachable, null, 2));
    return;
  }
  const baseline = fs.existsSync(baselinePath)
    ? JSON.parse(fs.readFileSync(baselinePath, 'utf8'))
    : [];
  const res = evaluateReachabilityRatchet(unreachable, baseline);
  if (!res.ok) {
    if (res.added.length > 0) {
      console.error(`Unreachable apps/nsh/src files not in baseline (${res.added.length}):`);
      for (const f of res.added) console.error(`  + ${f}`);
    }
    if (res.stale.length > 0) {
      console.error(
        `Stale entries in nsh-reachable-baseline.json now reachable or deleted (${res.stale.length}):`,
      );
      for (const f of res.stale) console.error(`  - ${f}`);
    }
    console.error(
      '[nsh-reachable-gate] Wire every new apps/nsh/src/features/ screen into navigation and apps/nsh/feature-map/map.ts, or delete dead views (see AGENTS.md; re-run `node scripts/gates/nsh-reachable-gate.mjs`).',
    );
    process.exit(1);
  }
  console.log(
    `nsh-reachable-gate passed (${unreachable.length} frozen baseline entries, 0 new orphans)`,
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main();
}
