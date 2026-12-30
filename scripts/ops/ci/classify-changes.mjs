#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ALLOWED_VITEST_SHARDS = Object.freeze([1, 2, 4, 6]);
const TARGET_SHARD_MS = 140_000;
const DEFAULT_ROOT = resolve(import.meta.dirname, '../../..');
const DEFAULT_TIMINGS_REL = 'scripts/testing/vitest-light-timings.json';

const SKIP_DIRS = new Set(['node_modules', 'target', 'dist', '.git', '.turbo', '.next']);
const SOURCE_EXT_RE = /\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const IMPORT_SPEC_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;

const DOC_ONLY_FILE_RE = /^(?:docs\/|.+\.(?:md|mdx)$)/;
const PROMPT_OR_WF_RE =
  /^(?:packages\/shared\/src\/prompts\/|apps\/server\/src\/prompts\/|\.github\/)/;
const HAS_DOCS_RE =
  /^(?:docs\/|site\/|.+\.(?:md|mdx)$|ARCHITECTURE\.md$|CONTRIBUTING\.md$|SECURITY\.md$)/;
const VITEST_LIGHT_RE =
  /^(?:apps\/server\/|apps\/daemon\/|packages\/|scripts\/|\.github\/workflows\/ci\.yml$|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|vitest)/;
const NATIVE_DIRECT_RE =
  /^(?:apps\/nsh\/|scripts\/testing\/verify-cairn\/scripts\/|scripts\/testing\/install-nsh\.mjs$|scripts\/testing\/nsh-test-shard\.mjs$|scripts\/testing\/nsh-test-timings\.json$|scripts\/site\/)/;
const SHARED_UI_ONLY_RE = /^packages\/shared\/src\/(?:i18n|ui-tokens)\//;
const NEEDS_INTEGRATION_RE =
  /^(?:apps\/server\/|apps\/daemon\/|integration\/|packages\/shared\/|packages\/oar-runtime\/|scripts\/|\.github\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$)/;
const PR_INTEGRATION_RE =
  /^(?:packages\/oar-runtime\/|packages\/shared\/|integration\/|apps\/server\/src\/services\/coordinator\/|apps\/daemon\/src\/engine\/oar\/)/;
const OPS_TESTS_BASE_RE = /^(?:\.github\/|package\.json$|pnpm-lock\.yaml$)/;
const TLA_TLC_RE =
  /^(?:docs\/tla\/|scripts\/gates\/tla-tlc-check\.|scripts\/gates\/tla-inventory-gate\.|\.github\/workflows\/ci\.yml$)/;
const MACOS_CROSS_OS_RE =
  /^(?:apps\/nsh\/native\/|apps\/nsh\/nsh\.json$|packages\/shared\/src\/shell-env|packages\/shared\/test\/shell-env|apps\/server\/src\/lib\/env-proxy|apps\/server\/test\/env-proxy|scripts\/testing\/install-nsh\.mjs$)/;
const NSH_NATIVE_RE =
  /^(?:apps\/nsh\/native\/|apps\/nsh\/nsh\.json$|apps\/nsh\/\.cargo\/|apps\/nsh\/Cargo\.|apps\/nsh\/tsconfig\.json$|scripts\/testing\/install-nsh\.mjs$|(?:.*\/)?Cargo\.(?:toml|lock)$|(?:.*\/)?rust-toolchain(?:\.toml)?$)/;
const WINDOWS_DAEMON_RE = /^(?:apps\/daemon\/|packages\/oar-runtime\/|packages\/shared\/)/;

function runGit(cwd, args) {
  try {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return '';
  }
}

export function resolveBaseRef({ eventName = '', eventBase = '', cwd = DEFAULT_ROOT } = {}) {
  if (eventName === 'pull_request' && runGit(cwd, ['rev-parse', '--verify', '-q', 'HEAD^2'])) {
    return runGit(cwd, ['rev-parse', 'HEAD^1']);
  }
  if (eventName === 'merge_group' && runGit(cwd, ['rev-parse', '--verify', '-q', 'origin/main'])) {
    return runGit(cwd, ['merge-base', 'origin/main', 'HEAD']);
  }
  const cleanBase = String(eventBase ?? '').trim();
  if (cleanBase && !/^0+$/.test(cleanBase)) {
    try {
      execFileSync('git', ['cat-file', '-e', `${cleanBase}^{commit}`], { cwd, stdio: 'ignore' });
      return runGit(cwd, ['merge-base', cleanBase, 'HEAD']) || cleanBase;
    } catch {
      return '';
    }
  }
  return '';
}

function walkSourceFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkSourceFiles(full, out);
    else if (SOURCE_EXT_RE.test(entry.name)) out.push(full);
  }
  return out;
}

function loadSharedExportMap(repoRoot) {
  const pkgPath = join(repoRoot, 'packages/shared/package.json');
  const map = new Map();
  if (!existsSync(pkgPath)) return map;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      if (typeof target !== 'string') continue;
      const spec =
        subpath === '.' ? '@cairn/shared' : `@cairn/shared/${subpath.replace(/^\.\//, '')}`;
      map.set(spec, resolve(repoRoot, 'packages/shared', target));
    }
  } catch {
    return map;
  }
  return map;
}

function resolveImportTarget(fromFile, spec, sharedExports) {
  if (sharedExports.has(spec)) {
    const mapped = sharedExports.get(spec);
    return existsSync(mapped) && statSync(mapped).isFile() ? mapped : null;
  }
  if (!spec.startsWith('.')) return null;
  const base = resolve(dirname(fromFile), spec);
  const stripped = base.replace(/\.(?:js|jsx|mjs|cjs)$/, '');
  const candidates = [
    base,
    `${stripped}.ts`,
    `${stripped}.tsx`,
    `${stripped}.js`,
    `${stripped}.mjs`,
    join(stripped, 'index.ts'),
    join(stripped, 'index.tsx'),
    join(stripped, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

export function collectNativeSharedDeps(repoRoot = DEFAULT_ROOT) {
  const sharedExports = loadSharedExportMap(repoRoot);
  const seeds = [
    ...walkSourceFiles(join(repoRoot, 'apps/nsh')),
    ...walkSourceFiles(join(repoRoot, 'scripts/site')),
  ];
  const reachable = new Set();
  const visited = new Set(seeds);
  const queue = [...seeds];
  while (queue.length > 0) {
    const file = queue.shift();
    let text = '';
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const match of text.matchAll(IMPORT_SPEC_RE)) {
      const spec = match[1] || match[2];
      if (!spec) continue;
      const target = resolveImportTarget(file, spec, sharedExports);
      if (!target) continue;
      const rel = relative(repoRoot, target).replaceAll('\\', '/');
      if (rel.startsWith('packages/shared/')) {
        reachable.add(rel);
        if (!visited.has(target)) {
          visited.add(target);
          queue.push(target);
        }
      }
    }
  }
  return reachable;
}

function loadTimings(repoRoot) {
  const full = join(repoRoot, DEFAULT_TIMINGS_REL);
  if (!existsSync(full)) return {};
  try {
    const parsed = JSON.parse(readFileSync(full, 'utf8'));
    return parsed?.timings && typeof parsed.timings === 'object' ? parsed.timings : {};
  } catch {
    return {};
  }
}

export function computeVitestShards({
  scope = 'all',
  eventName = 'pull_request',
  timings = {},
} = {}) {
  if (eventName !== 'pull_request') return 6;
  const entries = Object.entries(timings).filter(([, ms]) => typeof ms === 'number' && ms >= 0);
  if (entries.length === 0) return 6;
  const rawScope = String(scope ?? '').trim();
  let scoped = entries;
  if (rawScope && rawScope !== 'all') {
    const prefixes = rawScope
      .split(',')
      .map((p) => p.trim())
      .filter(Boolean);
    const matched = entries.filter(([file]) => prefixes.some((prefix) => file.startsWith(prefix)));
    if (matched.length > 0) scoped = matched;
  }
  let totalMs = 0;
  let maxFileMs = 0;
  for (const [, ms] of scoped) {
    totalMs += ms;
    if (ms > maxFileMs) maxFileMs = ms;
  }
  const denominator = Math.max(TARGET_SHARD_MS, maxFileMs);
  const raw = Math.max(1, Math.ceil(totalMs / denominator));
  for (const bucket of ALLOWED_VITEST_SHARDS) {
    if (bucket >= raw) return bucket;
  }
  return 6;
}

function touchesNativeSharedDep(codeChanged, repoRoot) {
  const sharedFiles = codeChanged.filter((f) => f.startsWith('packages/shared/'));
  if (sharedFiles.length === 0) return false;
  let deps = null;
  for (const file of sharedFiles) {
    if (file === 'packages/shared/package.json' || file === 'packages/shared/tsconfig.json') {
      return true;
    }
    if (file.startsWith('packages/shared/test/')) continue;
    if (!existsSync(join(repoRoot, file))) return true;
    if (!deps) deps = collectNativeSharedDeps(repoRoot);
    if (deps.has(file)) return true;
  }
  return false;
}

function resolveVitestScope(codeChanged, eventName, vitestLight) {
  if (eventName !== 'pull_request' || !vitestLight || codeChanged.length === 0) return 'all';
  if (codeChanged.every((f) => f.startsWith('apps/server/'))) return 'apps/server/';
  if (codeChanged.every((f) => f.startsWith('apps/daemon/'))) return 'apps/daemon/';
  if (codeChanged.every((f) => f.startsWith('packages/shared/test/'))) return 'packages/shared/';
  if (codeChanged.every((f) => f.startsWith('packages/oar-runtime/test/')))
    return 'packages/oar-runtime/';
  if (codeChanged.every((f) => f.startsWith('eval/'))) return 'eval/';
  return 'all';
}

export function classifyChanges(
  changedFiles,
  {
    eventName = 'pull_request',
    isDraft = false,
    baseSha = '',
    repoRoot = DEFAULT_ROOT,
    timings = null,
  } = {},
) {
  const changed = changedFiles.map((f) => String(f ?? '').trim()).filter(Boolean);
  const isFallbackPkg = changed.length === 1 && changed[0] === 'package.json';
  const codeSet = new Set(changed.filter((f) => !DOC_ONLY_FILE_RE.test(f)));
  for (const f of changed) {
    if (PROMPT_OR_WF_RE.test(f)) codeSet.add(f);
  }
  const codeChanged = [...codeSet];
  const hasCode = codeChanged.length > 0;
  const hasDocs = isFallbackPkg || changed.some((f) => HAS_DOCS_RE.test(f));
  const isSelfRouting = codeChanged.some(
    (f) => f === '.github/workflows/ci.yml' || f === 'scripts/ops/ci/classify-changes.mjs',
  );

  let vitestLight = hasCode && (isFallbackPkg || codeChanged.some((f) => VITEST_LIGHT_RE.test(f)));
  let nativeClient =
    hasCode &&
    (isFallbackPkg ||
      isSelfRouting ||
      codeChanged.some((f) => NATIVE_DIRECT_RE.test(f)) ||
      touchesNativeSharedDep(codeChanged, repoRoot));

  const vitestScope = resolveVitestScope(codeChanged, eventName, vitestLight);
  const shardCount = computeVitestShards({
    scope: vitestScope,
    eventName,
    timings: timings ?? loadTimings(repoRoot),
  });
  const vitestShards = JSON.stringify(Array.from({ length: shardCount }, (_, idx) => idx + 1));

  const backendShared = codeChanged.filter((f) => !SHARED_UI_ONLY_RE.test(f));
  const needsIntegration = hasCode && codeChanged.some((f) => NEEDS_INTEGRATION_RE.test(f));
  let prIntegration = hasCode && backendShared.some((f) => PR_INTEGRATION_RE.test(f));
  const heavy = eventName !== 'pull_request' && hasCode;

  let opsTests =
    changed.some((f) => OPS_TESTS_BASE_RE.test(f)) ||
    codeChanged.some((f) => f.startsWith('scripts/'));
  let tlaTlc = isSelfRouting || changed.some((f) => TLA_TLC_RE.test(f));

  let macosCrossOs =
    hasCode &&
    (isFallbackPkg || isSelfRouting || codeChanged.some((f) => MACOS_CROSS_OS_RE.test(f)));
  let nshNative =
    hasCode && (isFallbackPkg || isSelfRouting || codeChanged.some((f) => NSH_NATIVE_RE.test(f)));
  let windowsDaemon =
    hasCode &&
    (isFallbackPkg || isSelfRouting || backendShared.some((f) => WINDOWS_DAEMON_RE.test(f)));
  let crossOs = macosCrossOs || windowsDaemon;
  const docsOnly = !hasCode && !tlaTlc && !opsTests;

  if (eventName === 'pull_request' && isDraft && hasCode) {
    vitestLight = false;
    prIntegration = false;
    opsTests = false;
    tlaTlc = false;
    nativeClient = false;
    crossOs = false;
    macosCrossOs = false;
    windowsDaemon = false;
    nshNative = false;
  }

  return {
    'has-code': String(hasCode),
    'has-docs': String(hasDocs),
    'docs-only': String(docsOnly),
    'base-sha': baseSha,
    'vitest-light': String(vitestLight),
    'vitest-scope': vitestScope,
    'vitest-shards': vitestShards,
    'needs-integration': String(needsIntegration),
    'pr-integration': String(prIntegration),
    heavy: String(heavy),
    'ops-tests': String(opsTests),
    'tla-tlc': String(tlaTlc),
    'native-client': String(nativeClient),
    'cross-os': String(crossOs),
    'macos-cross-os': String(macosCrossOs),
    'windows-daemon': String(windowsDaemon),
    'nsh-native': String(nshNative),
  };
}

function main() {
  const eventName = process.env.EVENT_NAME ?? '';
  const eventBase = process.env.EVENT_BASE ?? '';
  const isDraft = process.env.IS_DRAFT === 'true';
  const cwd = process.cwd();
  const baseSha = resolveBaseRef({ eventName, eventBase, cwd });
  const changedFiles = baseSha
    ? runGit(cwd, ['diff', '--name-only', baseSha, 'HEAD'])
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
    : ['package.json'];
  const outputs = classifyChanges(changedFiles, {
    eventName,
    isDraft,
    baseSha,
    repoRoot: cwd,
  });
  const lines = Object.entries(outputs)
    .map(([k, v]) => `${k}=${v}\n`)
    .join('');
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, lines);
  } else {
    process.stdout.write(lines);
  }
}

const isEntrypoint =
  process.argv[1] &&
  existsSync(resolve(process.argv[1])) &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  main();
}
