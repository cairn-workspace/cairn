#!/usr/bin/env node
// Authoritative docs: docs/ops/ci-playbook.md and AGENTS.md.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  classifyChanges,
  loadTimingsMap,
  MAX_VITEST_LIGHT_SHARDS,
} from '../ops/ci/classify-changes.mjs';
import { partitionByTiming } from '../testing/nsh-test-shard.mjs';
import { filterVitestFilesByScope } from '../testing/vitest-balanced-shard.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const SOURCE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const IMPORT_SPEC_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

function walkFiles(rootDir, relDir) {
  const start = join(rootDir, relDir);
  if (!existsSync(start)) return [];
  const out = [];
  const stack = [relDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    const abs = join(rootDir, cur);
    for (const entry of readdirSync(abs, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === 'dist') {
        continue;
      }
      const next = posix.join(cur, entry.name);
      if (entry.isDirectory()) stack.push(next);
      else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name)) out.push(next);
    }
  }
  return out.sort();
}

function loadSharedExportsMap(rootDir) {
  const pkgPath = join(rootDir, 'packages/shared/package.json');
  if (!existsSync(pkgPath)) return new Map();
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  const map = new Map();
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    if (typeof target !== 'string') continue;
    const key = subpath === '.' ? '@cairn/shared' : `@cairn/shared/${subpath.slice(2)}`;
    map.set(key, posix.normalize(posix.join('packages/shared', target)));
  }
  return map;
}

function isExistingFile(absPath) {
  try {
    return statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function resolveImportTarget(rootDir, fromRel, spec, sharedExports) {
  if (spec.startsWith('@cairn/shared')) {
    return sharedExports.get(spec) ?? null;
  }
  if (!spec.startsWith('.')) return null;
  const base = posix.normalize(posix.join(posix.dirname(fromRel), spec));
  const stripped = base.replace(/\.(js|mjs|cjs|jsx)$/, '');
  const candidates = [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.mts`,
    `${stripped}.js`,
    `${stripped}/index.ts`,
    `${stripped}/index.tsx`,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}/index.ts`,
  ];
  for (const cand of candidates) {
    if (isExistingFile(join(rootDir, cand))) return cand;
  }
  return null;
}

export function checkNshSharedImportBoundary({
  rootDir = REPO_ROOT,
  classifier = classifyChanges,
} = {}) {
  const sharedExports = loadSharedExportsMap(rootDir);
  const queue = walkFiles(rootDir, 'apps/nsh');
  const visited = new Set();
  const reachableShared = new Set();
  const edges = new Map();

  while (queue.length > 0) {
    const file = queue.shift();
    if (visited.has(file)) continue;
    visited.add(file);
    const abs = join(rootDir, file);
    if (!isExistingFile(abs)) continue;
    const src = readFileSync(abs, 'utf8');
    for (const match of src.matchAll(IMPORT_SPEC_RE)) {
      const spec = match[1] ?? match[2];
      if (!spec) continue;
      const target = resolveImportTarget(rootDir, file, spec, sharedExports);
      if (!target) continue;
      if (target.startsWith('packages/shared/')) {
        reachableShared.add(target);
        if (!edges.has(target)) edges.set(target, file);
      }
      if (
        (target.startsWith('apps/nsh/') || target.startsWith('packages/shared/src/')) &&
        !visited.has(target)
      ) {
        queue.push(target);
      }
    }
  }

  const violations = [];
  for (const sharedFile of [...reachableShared].sort()) {
    for (const eventName of ['pull_request', 'merge_group']) {
      const out = classifier({ changedFiles: [sharedFile], eventName });
      if (out['native-client'] !== 'true') {
        violations.push(
          `${sharedFile} is transitively imported from ${edges.get(sharedFile)} but native-client=${out['native-client']} on ${eventName}`,
        );
      }
    }
  }
  return {
    ok: violations.length === 0,
    scannedFiles: visited.size,
    reachableSharedCount: reachableShared.size,
    violations,
  };
}

function loadWorkspacePackages(rootDir) {
  const pkgs = [];
  for (const group of ['apps', 'packages']) {
    const absGroup = join(rootDir, group);
    if (!existsSync(absGroup)) continue;
    for (const entry of readdirSync(absGroup, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgRel = posix.join(group, entry.name);
      const pkgJsonPath = join(rootDir, pkgRel, 'package.json');
      if (!existsSync(pkgJsonPath)) continue;
      const json = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
      const deps = { ...json.dependencies, ...json.devDependencies };
      const workspaceDeps = Object.entries(deps)
        .filter(([, ver]) => typeof ver === 'string' && ver.startsWith('workspace:'))
        .map(([name]) => name);
      pkgs.push({ name: json.name, dir: `${pkgRel}/`, workspaceDeps });
    }
  }
  return pkgs;
}

function reverseClosure(pkgs, targetName) {
  const byName = new Map(pkgs.map((p) => [p.name, p]));
  const dependents = new Map(pkgs.map((p) => [p.name, []]));
  for (const p of pkgs) {
    for (const dep of p.workspaceDeps) {
      if (dependents.has(dep)) dependents.get(dep).push(p.name);
    }
  }
  const visited = new Set();
  const stack = [targetName];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (visited.has(cur) || !byName.has(cur)) continue;
    visited.add(cur);
    for (const next of dependents.get(cur) ?? []) {
      if (!visited.has(next)) stack.push(next);
    }
  }
  return [...visited].map((name) => byName.get(name));
}

export function checkReverseDepClosure({
  rootDir = REPO_ROOT,
  classifier = classifyChanges,
  timings = {},
} = {}) {
  const pkgs = loadWorkspacePackages(rootDir);
  const testedDirs = new Set([
    'apps/server/',
    'apps/daemon/',
    'packages/oar-runtime/',
    'packages/shared/',
  ]);
  const probes = [
    { pkgName: '@cairn/shared', file: 'packages/shared/src/models/catalog.ts' },
    { pkgName: '@cairn/shared', file: 'packages/shared/src/node/local-api-command.ts' },
    { pkgName: '@cairn/oar-runtime', file: 'packages/oar-runtime/src/index.ts' },
    { pkgName: '@xiechimon/cairn', file: 'apps/server/src/index.ts' },
    { pkgName: '@xiechimon/cairn-cli', file: 'apps/daemon/src/cli.ts' },
  ];
  const violations = [];
  for (const probe of probes) {
    const closure = reverseClosure(pkgs, probe.pkgName).filter((p) => testedDirs.has(p.dir));
    if (closure.length === 0) continue;
    const out = classifier({ changedFiles: [probe.file], eventName: 'pull_request', timings });
    if (out['vitest-light'] !== 'true') {
      violations.push(`${probe.file} disabled vitest-light`);
      continue;
    }
    const scope = out['vitest-scope'];
    if (scope === 'all') continue;
    const prefixes = scope
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    for (const depPkg of closure) {
      if (!prefixes.some((prefix) => depPkg.dir.startsWith(prefix))) {
        violations.push(
          `${probe.file} scoped vitest-light to "${scope}", missing reverse dependent ${depPkg.dir} (${depPkg.name})`,
        );
      }
    }
  }
  return { ok: violations.length === 0, violations };
}

export function checkShardCompleteness({ classifier = classifyChanges, timings = {} } = {}) {
  const violations = [];
  const sampleFiles =
    Object.keys(timings).length > 0
      ? Object.keys(timings).sort()
      : [
          'apps/server/test/a.test.ts',
          'apps/server/test/b.test.ts',
          'apps/daemon/test/a.test.ts',
          'apps/daemon/test/b.test.ts',
          'packages/shared/test/a.test.ts',
          'packages/oar-runtime/test/a.test.ts',
        ];

  for (const scope of ['all', 'apps/server/', 'apps/daemon/', 'packages/shared/']) {
    const scoped = filterVitestFilesByScope(sampleFiles, scope);
    for (let total = 1; total <= MAX_VITEST_LIGHT_SHARDS; total += 1) {
      const seen = new Set();
      for (let idx = 1; idx <= total; idx += 1) {
        const res = partitionByTiming(scoped, idx, total, timings, 400);
        for (const f of res.files) {
          if (seen.has(f)) {
            violations.push(`duplicate file ${f} in scope=${scope} shard=${idx}/${total}`);
          }
          seen.add(f);
        }
      }
      if (seen.size !== scoped.length) {
        violations.push(
          `incomplete partition for scope=${scope} total=${total}: covered ${seen.size}/${scoped.length}`,
        );
      }
    }
  }

  for (const files of [
    ['apps/server/src/index.ts'],
    ['apps/daemon/test/cli-worker-tools.test.ts'],
    ['packages/shared/test/snapshot.test.ts'],
    ['packages/shared/src/node/local-api-command.ts'],
  ]) {
    const mg = classifier({ changedFiles: files, eventName: 'merge_group', timings });
    if (mg['vitest-scope'] !== 'all' || mg['vitest-shards'] !== '[1,2,3,4,5,6]') {
      violations.push(
        `merge_group must stay full (scope=all, shards=[1,2,3,4,5,6]) for ${files.join(',')}; got scope=${mg['vitest-scope']} shards=${mg['vitest-shards']}`,
      );
    }
    const pr = classifier({ changedFiles: files, eventName: 'pull_request', timings });
    if (pr['vitest-light'] === 'true') {
      const parsed = JSON.parse(pr['vitest-shards'] || '[]');
      if (!Array.isArray(parsed) || parsed.length < 1) {
        violations.push(`empty vitest-shards for ${files.join(',')}`);
      }
    }
  }

  return { ok: violations.length === 0, violations };
}

export function runCiRoutingBoundaryGate(rootDir = REPO_ROOT) {
  const timings = loadTimingsMap(join(rootDir, 'scripts/testing/vitest-light-timings.json'));
  const nsh = checkNshSharedImportBoundary({ rootDir });
  const closure = checkReverseDepClosure({ rootDir, timings });
  const shards = checkShardCompleteness({ timings });
  const violations = [...nsh.violations, ...closure.violations, ...shards.violations];
  return { ok: violations.length === 0, nsh, closure, shards, violations };
}

function main() {
  const result = runCiRoutingBoundaryGate(REPO_ROOT);
  if (result.ok) {
    console.log(
      `[ci-routing-boundary-gate] PASS (nsh scanned=${result.nsh.scannedFiles}, shared reachable=${result.nsh.reachableSharedCount})`,
    );
    return;
  }
  console.error(
    `[ci-routing-boundary-gate] FAIL (${result.violations.length} violation(s); see docs/ops/ci-playbook.md):`,
  );
  for (const v of result.violations) console.error(`  - ${v}`);
  process.exitCode = 1;
}

if (
  process.argv[1] &&
  pathToFileURL(realpathSync(resolve(process.argv[1]))).href === import.meta.url
) {
  main();
}
