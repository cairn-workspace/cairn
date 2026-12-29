#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const DEFAULT_RATCHET_PATH = resolve(REPO_ROOT, 'scripts/gates/platform-parity-ratchet.json');

const TS_ROOT_REL = 'apps/nsh/src';
const TS_ALLOW_PREFIX = 'apps/nsh/src/lib/platform/';
const RUST_ROOT_REL = 'apps/nsh/native/src';
const RUST_ALLOW_PREFIX = 'apps/nsh/native/src/platform/';

const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'target', '.nsh']);

export const TS_FORBIDDEN_RE = /\b(?:platform\.os|process\.platform|isMacDesktop)\b/g;
export const RUST_FORBIDDEN_RE =
  /#\[cfg\([^\]]*(?:target_os|windows|macos)[^\]]*\)\]|\bcfg!\([^)]*(?:target_os|windows|macos)[^)]*\)/g;

function toPosix(p) {
  return p.replaceAll('\\', '/');
}

function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function isTsProdFile(rel) {
  let matched = false;
  for (const ext of TS_EXTS) {
    if (rel.endsWith(ext)) {
      matched = true;
      break;
    }
  }
  if (!matched) return false;
  if (rel.endsWith('.d.ts') || rel.endsWith('.d.mts')) return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel)) return false;
  return true;
}

function walkFiles(dirAbs, rootAbs, predicate, out = []) {
  if (!existsSync(dirAbs)) return out;
  for (const name of readdirSync(dirAbs)) {
    if (SKIP_DIRS.has(name)) continue;
    const full = join(dirAbs, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, rootAbs, predicate, out);
    } else if (st.isFile()) {
      const rel = toPosix(relative(rootAbs, full));
      if (predicate(rel)) out.push({ full, rel });
    }
  }
  return out;
}

export function countForbiddenMatches(source, regex) {
  const cleaned = stripComments(source);
  const re = new RegExp(regex.source, regex.flags);
  let count = 0;
  for (const _ of cleaned.matchAll(re)) {
    count += 1;
  }
  return count;
}

export function scanPlatformChecks(rootDir = REPO_ROOT) {
  const tsCounts = {};
  const rustCounts = {};

  const tsFiles = walkFiles(join(rootDir, TS_ROOT_REL), rootDir, (rel) => {
    if (rel.startsWith(TS_ALLOW_PREFIX)) return false;
    return isTsProdFile(rel);
  });
  for (const { full, rel } of tsFiles.sort((a, b) => a.rel.localeCompare(b.rel))) {
    const count = countForbiddenMatches(readFileSync(full, 'utf8'), TS_FORBIDDEN_RE);
    if (count > 0) tsCounts[rel] = count;
  }

  const rustFiles = walkFiles(join(rootDir, RUST_ROOT_REL), rootDir, (rel) => {
    if (rel.startsWith(RUST_ALLOW_PREFIX)) return false;
    return rel.endsWith('.rs');
  });
  for (const { full, rel } of rustFiles.sort((a, b) => a.rel.localeCompare(b.rel))) {
    const count = countForbiddenMatches(readFileSync(full, 'utf8'), RUST_FORBIDDEN_RE);
    if (count > 0) rustCounts[rel] = count;
  }

  return { ts: tsCounts, rust: rustCounts };
}

function sumValues(map) {
  let total = 0;
  for (const value of Object.values(map)) {
    total += value;
  }
  return total;
}

export function evaluatePlatformParity({ rootDir = REPO_ROOT, ratchet } = {}) {
  const current = scanPlatformChecks(rootDir);
  const baseline = ratchet ?? { ts: {}, rust: {} };
  const violations = [];
  const improvements = [];

  for (const bucket of ['ts', 'rust']) {
    const curMap = current[bucket] ?? {};
    const baseMap = baseline[bucket] ?? {};
    const allFiles = new Set([...Object.keys(curMap), ...Object.keys(baseMap)]);
    for (const file of [...allFiles].sort()) {
      const cur = curMap[file] ?? 0;
      const base = baseMap[file] ?? 0;
      if (cur > base) {
        violations.push({
          bucket,
          file,
          baseline: base,
          current: cur,
          delta: cur - base,
        });
      } else if (cur < base) {
        improvements.push({
          bucket,
          file,
          baseline: base,
          current: cur,
          delta: cur - base,
        });
      }
    }
  }

  const currentTotal = sumValues(current.ts) + sumValues(current.rust);
  const baselineTotal = sumValues(baseline.ts ?? {}) + sumValues(baseline.rust ?? {});
  const netDelta = currentTotal - baselineTotal;

  return {
    ok: violations.length === 0 && netDelta <= 0,
    current,
    currentTotal,
    baselineTotal,
    netDelta,
    violations,
    improvements,
  };
}

export function runPlatformParityGate({
  rootDir = REPO_ROOT,
  ratchetPath = DEFAULT_RATCHET_PATH,
  writeBaseline = false,
  log = (msg) => console.log(msg),
  error = (msg) => console.error(msg),
} = {}) {
  if (writeBaseline) {
    const scanned = scanPlatformChecks(rootDir);
    const payload = {
      schemaVersion: 1,
      ts: scanned.ts,
      rust: scanned.rust,
    };
    writeFileSync(ratchetPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    log(
      `[platform-parity-gate] WROTE baseline (${Object.keys(scanned.ts).length} TS files, ${Object.keys(scanned.rust).length} Rust files)`,
    );
    return { code: 0, ok: true };
  }

  if (!existsSync(ratchetPath)) {
    error(`[platform-parity-gate] FAIL: missing ratchet file ${ratchetPath}`);
    return { code: 1, ok: false };
  }

  const ratchet = JSON.parse(readFileSync(ratchetPath, 'utf8'));
  const result = evaluatePlatformParity({ rootDir, ratchet });
  if (!result.ok) {
    error(
      `[platform-parity-gate] FAIL: forbidden OS checks outside platform/ (net-delta=${result.netDelta}, violations=${result.violations.length})`,
    );
    for (const v of result.violations) {
      error(`  - [${v.bucket}] ${v.file}: ${v.baseline} -> ${v.current} (+${v.delta})`);
    }
    error(
      'Move OS branching into apps/nsh/src/lib/platform/ or apps/nsh/native/src/platform/ instead of adding direct OS checks (see apps/nsh/AGENTS.md).',
    );
    return { code: 1, ok: false, result };
  }

  log(
    `[platform-parity-gate] PASS (ts=${sumValues(result.current.ts)}/${Object.keys(result.current.ts).length}f, rust=${sumValues(result.current.rust)}/${Object.keys(result.current.rust).length}f, net-delta=${result.netDelta})`,
  );
  return { code: 0, ok: true, result };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const writeBaseline = process.argv.includes('--write-baseline');
  const outcome = runPlatformParityGate({ writeBaseline });
  process.exit(outcome.code);
}
