#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const NSH_SHARED_ALLOWED_PREFIXES = [
  'packages/shared/src/protocol/',
  'packages/shared/src/models/',
  'packages/shared/src/tools/',
  'packages/shared/src/i18n/',
  'packages/shared/src/ui-tokens/',
  'packages/shared/src/contracts/',
  'packages/shared/src/prompts/',
];

export const NSH_SHARED_EXCLUDED_PREFIXES = [
  'packages/shared/src/node/',
  'packages/shared/src/roles/',
  'packages/shared/test/',
];

export const MAX_VITEST_LIGHT_SHARDS = 6;
export const TARGET_VITEST_SHARD_BUDGET_MS = 135_000;

const DOC_ONLY_RE = /^(docs\/|.+\.(md|mdx)$)/;
const PROMPT_OR_WF_RE =
  /^(packages\/shared\/src\/prompts\/|apps\/server\/src\/prompts\/|\.github\/)/;
const HAS_DOCS_RE =
  /^(docs\/|site\/|.+\.(md|mdx)$|ARCHITECTURE\.md$|CONTRIBUTING\.md$|SECURITY\.md$)/;
const VITEST_LIGHT_RE =
  /^(apps\/server\/|apps\/daemon\/|packages\/|infra\/workers\/|scripts\/|\.github\/workflows\/ci\.yml$|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$|vitest)/;
const NATIVE_CLIENT_NON_SHARED_RE =
  /^(apps\/nsh\/|scripts\/testing\/verify-cairn\/scripts\/|scripts\/testing\/install-nsh\.mjs$|scripts\/testing\/nsh-test-shard\.mjs$|scripts\/testing\/nsh-test-timings\.json$|scripts\/site\/|\.github\/workflows\/ci\.yml$|scripts\/ops\/ci\/classify-changes\.mjs$|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$)/;
const BACKEND_SHARED_IGNORED_RE = /^packages\/shared\/src\/(i18n|ui-tokens)\//;
const TEST_ONLY_INTEGRATION_IGNORED_RE =
  /^(packages\/shared\/test\/|packages\/oar-runtime\/test\/)/;
const NEEDS_INTEGRATION_RE =
  /^(apps\/server\/|apps\/daemon\/|integration\/|packages\/shared\/|packages\/oar-runtime\/|scripts\/|site\/|\.github\/|package\.json$|pnpm-lock\.yaml$|pnpm-workspace\.yaml$)/;
const PR_INTEGRATION_RE =
  /^(packages\/oar-runtime\/|packages\/shared\/|integration\/|site\/|apps\/server\/src\/services\/coordinator\/|apps\/daemon\/src\/engine\/oar\/)/;
const OPS_TESTS_CHANGED_RE = /^(\.github\/|package\.json$|pnpm-lock\.yaml$)/;
const OPS_TESTS_CODE_RE = /^scripts\//;
const TLA_TLC_RE = /^(docs\/tla\/|scripts\/gates\/tla-tlc-check\.|\.github\/workflows\/ci\.yml$)/;
const MACOS_CROSS_OS_RE =
  /^(apps\/nsh\/native\/|apps\/nsh\/nsh\.json$|packages\/shared\/src\/shell-env|packages\/shared\/test\/shell-env|apps\/server\/src\/lib\/env-proxy|apps\/server\/test\/env-proxy|scripts\/testing\/install-nsh\.mjs$|\.github\/workflows\/ci\.yml$)/;
const NSH_NATIVE_RE =
  /^(apps\/nsh\/native\/|apps\/nsh\/nsh\.json$|apps\/nsh\/\.cargo\/|apps\/nsh\/Cargo\.|apps\/nsh\/tsconfig\.json$|scripts\/testing\/install-nsh\.mjs$|\.github\/workflows\/ci\.yml$|(.*\/)?Cargo\.(toml|lock)$|(.*\/)?rust-toolchain(\.toml)?$)/;
const WINDOWS_DAEMON_RE =
  /^(apps\/daemon\/|packages\/oar-runtime\/|packages\/shared\/|\.github\/workflows\/ci\.yml$)/;

const SINGLE_SCOPE_RULES = [
  { prefix: 'apps/server/', scope: 'apps/server/' },
  { prefix: 'apps/daemon/', scope: 'apps/daemon/' },
  { prefix: 'packages/shared/test/', scope: 'packages/shared/' },
  { prefix: 'packages/oar-runtime/test/', scope: 'packages/oar-runtime/' },
  { prefix: 'infra/workers/', scope: 'infra/workers/' },
];

export function normalizeChangedPath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\.\//, '');
}

export function isNshSharedPath(filePath) {
  const clean = normalizeChangedPath(filePath);
  if (!clean.startsWith('packages/shared/')) return false;
  return !NSH_SHARED_EXCLUDED_PREFIXES.some((prefix) => clean.startsWith(prefix));
}

export function loadTimingsMap(timingsPath) {
  if (!timingsPath || !existsSync(timingsPath)) return {};
  const parsed = JSON.parse(readFileSync(timingsPath, 'utf8'));
  const raw = parsed && typeof parsed === 'object' && parsed.timings ? parsed.timings : parsed;
  const out = {};
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        out[key] = value;
      }
    }
  }
  return out;
}

export function computeVitestShardCount({
  scope = 'all',
  eventName = 'pull_request',
  vitestLight = false,
  timings = {},
} = {}) {
  if (!vitestLight) return 1;
  if (eventName !== 'pull_request') return MAX_VITEST_LIGHT_SHARDS;
  const rawScope = String(scope ?? 'all').trim();
  if (!rawScope || rawScope === 'all') return MAX_VITEST_LIGHT_SHARDS;

  const prefixes = rawScope
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  if (prefixes.length === 0) return MAX_VITEST_LIGHT_SHARDS;

  let scopedTotalMs = 0;
  for (const [file, ms] of Object.entries(timings ?? {})) {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) continue;
    if (prefixes.some((prefix) => file.startsWith(prefix))) {
      scopedTotalMs += ms;
    }
  }
  if (scopedTotalMs <= 0) return MAX_VITEST_LIGHT_SHARDS;
  return Math.min(
    MAX_VITEST_LIGHT_SHARDS,
    Math.max(1, Math.ceil(scopedTotalMs / TARGET_VITEST_SHARD_BUDGET_MS)),
  );
}

export function shardList(count) {
  const safeCount = Math.min(MAX_VITEST_LIGHT_SHARDS, Math.max(1, Math.floor(count)));
  return Array.from({ length: safeCount }, (_, i) => i + 1);
}

export function classifyChanges({
  changedFiles = [],
  eventName = 'pull_request',
  isDraft = false,
  baseSha = '',
  timings = {},
} = {}) {
  const changed = changedFiles.map(normalizeChangedPath).filter(Boolean);
  const isPackageJsonSentinel = changed.length === 1 && changed[0] === 'package.json';

  const codeChangedSet = new Set();
  for (const file of changed) {
    if (!DOC_ONLY_RE.test(file) || PROMPT_OR_WF_RE.test(file)) {
      codeChangedSet.add(file);
    }
  }
  const codeChanged = [...codeChangedSet];
  const codeIsSentinel = codeChanged.length === 1 && codeChanged[0] === 'package.json';
  const hasCode = codeChanged.length > 0;
  const hasDocs = isPackageJsonSentinel || changed.some((f) => HAS_DOCS_RE.test(f));

  let vitestLight = hasCode && (codeIsSentinel || codeChanged.some((f) => VITEST_LIGHT_RE.test(f)));
  let nativeClient =
    hasCode &&
    (codeIsSentinel ||
      codeChanged.some((f) => NATIVE_CLIENT_NON_SHARED_RE.test(f) || isNshSharedPath(f)));

  let vitestScope = 'all';
  if (eventName === 'pull_request' && vitestLight && codeChanged.length > 0) {
    for (const rule of SINGLE_SCOPE_RULES) {
      if (codeChanged.every((f) => f.startsWith(rule.prefix))) {
        vitestScope = rule.scope;
        break;
      }
    }
  }

  const backendSharedChanged = codeChanged.filter((f) => !BACKEND_SHARED_IGNORED_RE.test(f));
  const prIntegrationCandidates = backendSharedChanged.filter(
    (f) => !TEST_ONLY_INTEGRATION_IGNORED_RE.test(f),
  );
  const needsIntegration = hasCode && codeChanged.some((f) => NEEDS_INTEGRATION_RE.test(f));
  let prIntegration = hasCode && prIntegrationCandidates.some((f) => PR_INTEGRATION_RE.test(f));
  const heavy = eventName !== 'pull_request' && hasCode;

  let opsTests =
    changed.some((f) => OPS_TESTS_CHANGED_RE.test(f)) ||
    codeChanged.some((f) => OPS_TESTS_CODE_RE.test(f));
  let tlaTlc = changed.some((f) => TLA_TLC_RE.test(f));

  let macosCrossOs =
    hasCode && (codeIsSentinel || codeChanged.some((f) => MACOS_CROSS_OS_RE.test(f)));
  let nshNative = hasCode && (codeIsSentinel || codeChanged.some((f) => NSH_NATIVE_RE.test(f)));
  let windowsDaemon =
    hasCode && (codeIsSentinel || backendSharedChanged.some((f) => WINDOWS_DAEMON_RE.test(f)));
  let crossOs = macosCrossOs || windowsDaemon;

  const docsOnly = !hasCode && !tlaTlc && !opsTests;

  // Draft code PRs are rejected by `check`; skip heavy suites so WIP claim PRs do not starve queue runners.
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

  const vitestShardCount = computeVitestShardCount({
    scope: vitestScope,
    eventName,
    vitestLight,
    timings,
  });

  return {
    'has-code': String(hasCode),
    'has-docs': String(hasDocs),
    'docs-only': String(docsOnly),
    'base-sha': String(baseSha ?? ''),
    'vitest-light': String(vitestLight),
    'vitest-scope': vitestScope,
    'vitest-shards': JSON.stringify(shardList(vitestShardCount)),
    'vitest-shard-count': String(vitestShardCount),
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

function parseArgs(argv) {
  const opts = {
    event: 'pull_request',
    draft: false,
    baseSha: '',
    timings: '',
    changedEnv: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--event') opts.event = argv[++i] ?? opts.event;
    else if (arg === '--draft') opts.draft = String(argv[++i] ?? 'false') === 'true';
    else if (arg === '--base-sha') opts.baseSha = argv[++i] ?? '';
    else if (arg === '--timings') opts.timings = argv[++i] ?? '';
    else if (arg === '--changed-env') opts.changedEnv = argv[++i] ?? '';
  }
  return opts;
}

function main(argv) {
  const opts = parseArgs(argv);
  const rawChanged = opts.changedEnv
    ? (process.env[opts.changedEnv] ?? '')
    : readFileSync(0, 'utf8');
  const changedFiles = rawChanged
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const timings = loadTimingsMap(opts.timings);
  const result = classifyChanges({
    changedFiles,
    eventName: opts.event,
    isDraft: opts.draft,
    baseSha: opts.baseSha,
    timings,
  });
  for (const [key, value] of Object.entries(result)) {
    console.log(`${key}=${value}`);
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main(process.argv.slice(2));
}
