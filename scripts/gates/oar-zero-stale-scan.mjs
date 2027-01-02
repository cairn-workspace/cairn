#!/usr/bin/env node
// Reports stale references to retired machine execution endpoints and the
// Usage: node scripts/gates/oar-zero-stale-scan.mjs [--root <dir>] [--json] [--strict]
// The bare `step` definition in apps/server/src/db/schema-generation.ts is an
// intentional historical-schema artifact kept only for drizzle-kit generation

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  matchesGlob,
  relative,
  resolve,
  sep,
} from 'node:path';
import { GATE_JS_TS_EXT_RE, GATE_SKIP_DIRS } from '../lib/gate-scope.mjs';

const ROOT = resolve(import.meta.dirname, '../..');

const AREAS = [
  'apps/server/src',
  'apps/server/test',
  'integration',
  'eval',
  'apps/daemon/src',
  'packages/oar-runtime/src',
];

const EXCLUDED_PREFIXES = ['apps/server/drizzle/'];
const SKIP_DIRS = GATE_SKIP_DIRS;
const SOURCE_EXT = GATE_JS_TS_EXT_RE;

// Note: POST /api/machine/tool/:requestId is active (runner-hosted machine tool service).
const RETIRED_ENDPOINTS = [
  /\/api\/machine\/tasks\/claim(?![\w-])/g,
  /\/api\/machine\/done\//g,
  /\/api\/machine\/upload-urls(?![\w-])/g,
  /\/api\/machine\/steer(?![\w-])/g,
  /\/api\/machine\/stop(?![\w-])/g,
];

const COORDINATOR_RETIRED_TABLES = [
  'coordinator_conversation',
  'coordinator_entry',
  'coordinator_run',
  'coordinator_lease',
];

const COORDINATOR_RETIRED_SYMBOLS = [
  'coordinatorConversation',
  'coordinatorEntry',
  'coordinatorRun',
  'coordinatorLease',
];

const COORDINATOR_LEGACY_SYMBOLS = [...COORDINATOR_RETIRED_TABLES, ...COORDINATOR_RETIRED_SYMBOLS];

const HISTORICAL_SCHEMA_FILES = new Set(['apps/server/src/db/schema-generation.ts']);

const RETIRED_RUNTIME_DEPS = [
  /@earendil-works\/pi-durable(?![\w-])/g,
  /@cpajs\/cpa(?![\w-])/g,
  /jsonpath-plus(?![\w-])/g,
  /coordinator\/runtime/g,
];

const RETIRED_TERMINOLOGY = [
  /\bproviders\.summary\b/g,
  /\blightweight-model\b/g,
  /\blightweight(?:\s*\*\s*|\s+)(?:compaction\s+)?(?:model|summarizer)\b/gi,
  /\bcutIn\b/g,
];

const RETIRED_TABLES = [
  'step',
  'step_quota',
  'step_subscription',
  'step_schedule',
  'step_schedule_outcome',
  'step_memory_trace',
  'step_turn_state',
  'step_skill_injection',
  'step_blocker_handoff',
  'step_route',
  'step_usage',
  'steer_pending',
  'stop_pending',
  'queued_message',
  ...COORDINATOR_RETIRED_TABLES,
];

const RETIRED_SYMBOLS = [
  'step',
  'stepQuota',
  'stepSubscription',
  'stepSchedule',
  'stepScheduleOutcome',
  'stepMemoryTrace',
  'stepTurnState',
  'stepSkillInjection',
  'stepBlockerHandoff',
  'stepRoute',
  'stepUsage',
  'steerPending',
  'stopPending',
  'queuedMessage',
  ...COORDINATOR_RETIRED_SYMBOLS,
];

// Bare `step` is excluded from the literal-symbol detector: it collides with
// ordinary `step` identifiers throughout eval code. The import, query and
// definition detectors below still cover the bare table.
const LEGACY_STEP_SYMBOLS = [
  ...RETIRED_TABLES.filter(
    (table) => table !== 'step' && !COORDINATOR_RETIRED_TABLES.includes(table),
  ),
  ...RETIRED_SYMBOLS.filter(
    (symbol) => symbol !== 'step' && !COORDINATOR_RETIRED_SYMBOLS.includes(symbol),
  ),
];

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alternation = (values) =>
  [...values]
    .sort((left, right) => right.length - left.length)
    .map(escapeRegExp)
    .join('|');

const RETIRED_TABLE_PATTERN = alternation(RETIRED_TABLES);
const RETIRED_SYMBOL_PATTERN = alternation(RETIRED_SYMBOLS);
const RETIRED_SYMBOL_SET = new Set(RETIRED_SYMBOLS);

const STEP_IMPORT_NAMED =
  /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?\{([^}]*)\}\s*from\s*(['"])([^'"]*schema[^'"]*)\2/g;
const STEP_IMPORT_DEFAULT = new RegExp(
  `(?:^|\\n)\\s*(?:import|export)\\s+(?:type\\s+)?(?:${RETIRED_SYMBOL_PATTERN})\\s+from\\s*(['"])[^'"]*schema[^'"]*\\1`,
  'g',
);
const STEP_QUERY = new RegExp(
  `\\b(?:from|insert|update|delete|innerJoin|leftJoin|rightJoin|fullJoin)\\s*\\(\\s*(?:tx\\.)?(?:${RETIRED_SYMBOL_PATTERN})\\b`,
  'g',
);
const STEP_RAW_SQL = new RegExp(
  `\\b(?:from|join|into|update|delete)\\s+["\`]?(?:${RETIRED_TABLE_PATTERN})\\b`,
  'gi',
);
const STEP_DEFINITION = new RegExp(
  `\\bsqliteTable\\(\\s*(['"])(?:${RETIRED_TABLE_PATTERN})\\1\\s*[,)]`,
  'g',
);

const DETECTORS = [
  ['retiredEndpoints', 'retired endpoints'],
  ['legacyStepSymbols', 'legacy step symbols'],
  ['stepTableImports', 'step table imports'],
  ['stepTableQueries', 'step table queries'],
  ['stepTableDefinitions', 'step table definitions'],
  ['legacyCoordinatorSymbols', 'legacy coordinator symbols'],
  ['retiredRuntimeDeps', 'retired runtime deps'],
  ['retiredTerminology', 'retired terminology'],
];

const PATH_INTEGRITY_KINDS = [
  'agents-md-path',
  'merge-gate-exact-path',
  'merge-gate-empty-glob',
  'scripts-stale-reference',
  'retired-skill-in-autoload',
  'docs-unreachable',
  'retired-server-services-doc-path',
];

const AGENTS_ROOT_MAX_LINES = 120;
const AGENTS_ROOT_MAX_BYTES = 16384;
const AGENTS_SUBTREE_MAX_LINES = 160;
const AGENTS_SUBTREE_MAX_BYTES = 24576;
const RETIRED_SKILL_HEADER = /^>\s*\*\*(?:Retired|Deprecated)\b/m;

const REPO_ROOT_PREFIXES = [
  '.github/',
  'apps/',
  'packages/',
  'scripts/',
  'docs/',
  'integration/',
  'eval/',
  'infra/',
  'site/',
];
const GLOB_PATTERN_CHARS = /[*?[\]{}]/;
const KNOWN_FILE_EXTENSION =
  /\.(?:[cm]?[jt]sx?|jsonc?|mdx?|ya?ml|toml|sh|sql|rs|css|html?|txt|tla|cfg|lock|env|svg|png|jpe?g|webp|pdf)$/i;
const AGENTS_CODE_SPAN = /`([^`\n]+)`/g;
const SCRIPT_DOC_REFERENCE = /docs\/[A-Za-z0-9_./-]+\.md\b/g;
const RETIRED_BUILD_STEPS_ROUTE = '/api/builds/:id/steps';

const STRICT_CHECKS = [
  { area: 'apps/server/src', detector: 'retiredEndpoints' },
  { area: 'apps/server/src', detector: 'legacyStepSymbols' },
  { area: 'apps/server/src', detector: 'stepTableImports' },
  { area: 'apps/server/src', detector: 'stepTableQueries' },
  { area: 'apps/server/src', detector: 'legacyCoordinatorSymbols' },
  { area: 'apps/server/src', detector: 'retiredRuntimeDeps' },
  { area: 'apps/server/test', detector: 'retiredEndpoints' },
  { area: 'apps/server/test', detector: 'stepTableImports' },
  { area: 'apps/server/test', detector: 'retiredRuntimeDeps' },
  { area: 'apps/daemon/src', detector: 'retiredEndpoints' },
  { area: 'apps/daemon/src', detector: 'stepTableImports' },
  { area: 'apps/daemon/src', detector: 'legacyCoordinatorSymbols' },
  { area: 'apps/daemon/src', detector: 'retiredRuntimeDeps' },
  { area: 'integration', detector: 'retiredEndpoints' },
  { area: 'integration', detector: 'stepTableImports' },
  { area: 'integration', detector: 'stepTableQueries' },
  { area: 'integration', detector: 'legacyCoordinatorSymbols' },
  { area: 'integration', detector: 'retiredRuntimeDeps' },
  { area: 'eval', detector: 'retiredEndpoints' },
  { area: 'eval', detector: 'legacyStepSymbols' },
  { area: 'eval', detector: 'stepTableImports' },
  { area: 'eval', detector: 'stepTableQueries' },
  { area: 'eval', detector: 'stepTableDefinitions' },
  { area: 'eval', detector: 'legacyCoordinatorSymbols' },
  { area: 'eval', detector: 'retiredRuntimeDeps' },
  { area: 'packages/oar-runtime/src', detector: 'retiredRuntimeDeps' },
  { area: 'apps/server/src', detector: 'retiredTerminology' },
  { area: 'apps/daemon/src', detector: 'retiredTerminology' },
  { area: 'integration', detector: 'retiredTerminology' },
  { area: 'eval', detector: 'retiredTerminology' },
  { area: 'packages/oar-runtime/src', detector: 'retiredTerminology' },
];

function normalizePath(root, fullPath) {
  return relative(root, fullPath).split(sep).join('/');
}

function collectFiles(root, area) {
  const base = join(root, area);
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = normalizePath(root, full);
      if (EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) continue;
      if (entry.isDirectory()) walk(full);
      else if (SOURCE_EXT.test(entry.name)) out.push(full);
    }
  };
  walk(base);
  return out.sort();
}

function namedImportMentionsStep(text) {
  let count = 0;
  for (const match of text.matchAll(STEP_IMPORT_NAMED)) {
    for (const raw of match[1].split(',')) {
      const specifier = raw.trim().replace(/^type\s+/, '');
      if (RETIRED_SYMBOL_SET.has(specifier.split(/\s+as\s+/)[0].trim())) {
        count += 1;
        break;
      }
    }
  }
  return count;
}

function countStepImports(text) {
  return namedImportMentionsStep(text) + (text.match(STEP_IMPORT_DEFAULT)?.length ?? 0);
}

function emptyBucket() {
  return { count: 0, files: new Set() };
}

function addHits(bucket, file, hits) {
  if (hits === 0) return;
  bucket.count += hits;
  bucket.files.add(file);
}

function scanArea(root, area) {
  const files = collectFiles(root, area);
  const retiredEndpoints = emptyBucket();
  const legacyStepSymbols = {
    ...emptyBucket(),
    bySymbol: Object.fromEntries(LEGACY_STEP_SYMBOLS.map((symbol) => [symbol, 0])),
  };
  const stepTableImports = emptyBucket();
  const stepTableQueries = emptyBucket();
  const stepTableDefinitions = emptyBucket();
  const legacyCoordinatorSymbols = {
    ...emptyBucket(),
    bySymbol: Object.fromEntries(COORDINATOR_LEGACY_SYMBOLS.map((symbol) => [symbol, 0])),
  };
  const retiredRuntimeDeps = emptyBucket();
  const retiredTerminology = emptyBucket();

  for (const full of files) {
    const file = normalizePath(root, full);
    const text = readFileSync(full, 'utf8');

    for (const pattern of RETIRED_ENDPOINTS) {
      addHits(retiredEndpoints, file, text.match(pattern)?.length ?? 0);
    }

    for (const symbol of LEGACY_STEP_SYMBOLS) {
      const hits = text.match(new RegExp(`\\b${symbol}\\b`, 'g'))?.length ?? 0;
      if (hits === 0) continue;
      legacyStepSymbols.count += hits;
      legacyStepSymbols.files.add(file);
      legacyStepSymbols.bySymbol[symbol] += hits;
    }

    addHits(stepTableImports, file, countStepImports(text));
    addHits(
      stepTableQueries,
      file,
      (text.match(STEP_QUERY)?.length ?? 0) + (text.match(STEP_RAW_SQL)?.length ?? 0),
    );
    addHits(stepTableDefinitions, file, text.match(STEP_DEFINITION)?.length ?? 0);

    if (!HISTORICAL_SCHEMA_FILES.has(file)) {
      for (const symbol of COORDINATOR_LEGACY_SYMBOLS) {
        const hits = text.match(new RegExp(`\\b${symbol}\\b`, 'g'))?.length ?? 0;
        if (hits === 0) continue;
        legacyCoordinatorSymbols.count += hits;
        legacyCoordinatorSymbols.files.add(file);
        legacyCoordinatorSymbols.bySymbol[symbol] += hits;
      }
    }

    for (const pattern of RETIRED_RUNTIME_DEPS) {
      addHits(retiredRuntimeDeps, file, text.match(pattern)?.length ?? 0);
    }

    for (const pattern of RETIRED_TERMINOLOGY) {
      addHits(retiredTerminology, file, text.match(pattern)?.length ?? 0);
    }
  }

  const finalize = (bucket) => ({
    count: bucket.count,
    files: [...bucket.files].sort(),
  });

  return {
    area,
    filesScanned: files.length,
    retiredEndpoints: finalize(retiredEndpoints),
    legacyStepSymbols: {
      ...finalize(legacyStepSymbols),
      bySymbol: legacyStepSymbols.bySymbol,
    },
    stepTableImports: finalize(stepTableImports),
    stepTableQueries: finalize(stepTableQueries),
    stepTableDefinitions: finalize(stepTableDefinitions),
    legacyCoordinatorSymbols: {
      ...finalize(legacyCoordinatorSymbols),
      bySymbol: legacyCoordinatorSymbols.bySymbol,
    },
    retiredRuntimeDeps: finalize(retiredRuntimeDeps),
    retiredTerminology: finalize(retiredTerminology),
  };
}

function collectAllFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(normalizePath(root, full));
    }
  };
  if (existsSync(root)) walk(root);
  return out.sort();
}

function collectGitFiles(root, args) {
  try {
    const topLevel = execFileSync('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (realpathSync(topLevel) !== realpathSync(root)) return null;
    return execFileSync('git', ['-C', root, 'ls-files', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split('\n')
      .filter((file) => file.length > 0)
      .sort();
  } catch {
    return null;
  }
}

function collectTrackedFiles(root, fallback) {
  return collectGitFiles(root, []) ?? fallback;
}

function collectUnignoredFiles(root) {
  const files = collectGitFiles(root, ['--cached', '--others', '--exclude-standard']);
  return files?.filter((file) => existsSync(join(root, file))) ?? null;
}

function collectAgentsFiles(allFiles) {
  return allFiles.filter((file) => basename(file) === 'AGENTS.md');
}

function stripTokenPunctuation(token) {
  return token.replace(/^[('"]+/, '').replace(/[),'";:.]+$/, '');
}

function agentsPathTokens(text) {
  const tokens = [];
  for (const match of text.matchAll(AGENTS_CODE_SPAN)) {
    for (const rawToken of match[1].trim().split(/\s+/)) {
      const token = stripTokenPunctuation(rawToken);
      if (token.length > 0) tokens.push(token);
    }
  }
  return [...new Set(tokens)];
}

const GIT_REF_TOKENS = new Set(['origin/main']);
const GIT_OBJECT_SPEC = /^(?:HEAD|origin\/[A-Za-z0-9._/-]+):/;

function isAgentsPathCandidate(token) {
  if (
    token.length === 0 ||
    token.startsWith('/') ||
    token.startsWith('~') ||
    token.includes('://') ||
    GIT_REF_TOKENS.has(token) ||
    GIT_OBJECT_SPEC.test(token) ||
    GLOB_PATTERN_CHARS.test(token)
  )
    return false;
  const normalized = token.replace(/^\.\//, '');
  if (REPO_ROOT_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return true;
  return KNOWN_FILE_EXTENSION.test(normalized);
}

function insideRoot(root, fullPath) {
  const rel = relative(root, fullPath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function agentsReferenceExists(root, agentsFile, token, basenames) {
  const normalized = token.replace(/^\.\//, '');
  if (REPO_ROOT_PREFIXES.some((prefix) => normalized.startsWith(prefix))) {
    const fullPath = resolve(root, normalized);
    return insideRoot(root, fullPath) && existsSync(fullPath);
  }

  const agentsDirectory = dirname(join(root, agentsFile));
  if (!normalized.includes('/')) {
    const directPath = resolve(agentsDirectory, normalized);
    if (insideRoot(root, directPath) && existsSync(directPath)) return true;
    // Bare filenames are often module shorthand in agent docs. Treat them as
    // path references only when no file with that name exists anywhere in the
    // repository; this keeps refs like CONTEXT.md useful without requiring
    // readers to memorize where the glossary lives.
    return basenames.has(normalized);
  }
  const fullPath = resolve(agentsDirectory, normalized);
  return insideRoot(root, fullPath) && existsSync(fullPath);
}

function hasGlobPatternChars(value) {
  return GLOB_PATTERN_CHARS.test(value);
}

function mergeGateLists(config) {
  const lists = [];
  for (const list of ['autoMerge', 'protected', 'mergeGateSource']) {
    for (const entry of Array.isArray(config[list]) ? config[list] : []) {
      lists.push({ list, path: entry });
    }
  }
  if (config.humanQueue && typeof config.humanQueue === 'object') {
    for (const [group, entries] of Object.entries(config.humanQueue)) {
      for (const entry of Array.isArray(entries) ? entries : []) {
        lists.push({ list: `humanQueue.${group}`, path: entry });
      }
    }
  }
  return lists;
}

function extractScriptDocReferences(file, text) {
  if (!file.includes('.test.'))
    return [...text.matchAll(SCRIPT_DOC_REFERENCE)].map((match) => match[0]);

  // Test files use intentionally nonexistent docs paths as fixture input. In
  // those files only comments and inline-code citations count as documentation
  // references; plain string literals remain test data.
  const references = [];
  for (const line of text.split('\n')) {
    for (const match of line.matchAll(SCRIPT_DOC_REFERENCE)) {
      const before = line.slice(0, match.index);
      const after = line.slice(match.index + match[0].length);
      const comment =
        before.includes('//') ||
        before.trimStart().startsWith('#') ||
        before.trimStart().startsWith('*');
      const inlineCode = before.includes('`') && after.includes('`');
      if (comment || inlineCode) references.push(match[0]);
    }
  }
  return references;
}

function scanPathIntegrity(root) {
  const allFiles = collectAllFiles(root);
  const trackedFiles = collectTrackedFiles(root, allFiles);
  const unignoredFiles = collectUnignoredFiles(root) ?? allFiles;
  const basenames = new Set(unignoredFiles.map((file) => basename(file)));
  const violations = [];
  const warnings = [];
  const scanned = {
    agentsMdFiles: 0,
    mergeGateExactEntries: 0,
    mergeGateGlobs: 0,
    scriptFiles: 0,
  };

  for (const agentsFile of collectAgentsFiles(unignoredFiles)) {
    scanned.agentsMdFiles += 1;
    const text = readFileSync(join(root, agentsFile), 'utf8');
    const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
    const bytes = Buffer.byteLength(text, 'utf8');
    const maxLines = agentsFile === 'AGENTS.md' ? AGENTS_ROOT_MAX_LINES : AGENTS_SUBTREE_MAX_LINES;
    const maxBytes = agentsFile === 'AGENTS.md' ? AGENTS_ROOT_MAX_BYTES : AGENTS_SUBTREE_MAX_BYTES;
    if (lines > maxLines || bytes > maxBytes) {
      warnings.push({
        kind: 'agents-md-budget',
        sourceFile: agentsFile,
        path: `${lines}L/${bytes}B`,
      });
    }
    const reported = new Set();
    for (const token of agentsPathTokens(text)) {
      if (!isAgentsPathCandidate(token) || reported.has(token)) continue;
      if (!agentsReferenceExists(root, agentsFile, token, basenames)) {
        reported.add(token);
        violations.push({
          kind: 'agents-md-path',
          sourceFile: agentsFile,
          path: token,
        });
      }
    }
  }

  const gatePath = 'packages/shared/merge-gate-paths.json';
  const gateFullPath = join(root, gatePath);
  if (existsSync(gateFullPath)) {
    const config = JSON.parse(readFileSync(gateFullPath, 'utf8'));
    const entries = mergeGateLists(config);
    for (const entry of entries) {
      if (hasGlobPatternChars(entry.path)) continue;
      scanned.mergeGateExactEntries += 1;
      const fullPath = resolve(root, entry.path);
      if (!insideRoot(root, fullPath) || !existsSync(fullPath)) {
        violations.push({
          kind: 'merge-gate-exact-path',
          sourceFile: gatePath,
          list: entry.list,
          path: entry.path,
        });
      }
    }

    // `protected` and `humanQueue` intentionally carry defensive deny-list
    // globs that may match nothing yet. The empty-glob integrity gate applies
    // only to the affirmative autoMerge/mergeGateSource lists.
    for (const entry of entries) {
      if (!hasGlobPatternChars(entry.path)) continue;
      if (entry.list !== 'autoMerge' && entry.list !== 'mergeGateSource') continue;
      scanned.mergeGateGlobs += 1;
      if (!trackedFiles.some((file) => matchesGlob(file, entry.path))) {
        violations.push({
          kind: 'merge-gate-empty-glob',
          sourceFile: gatePath,
          list: entry.list,
          path: entry.path,
        });
      }
    }
  }

  const scriptFiles = allFiles.filter(
    (file) => file.startsWith('scripts/') && file !== 'scripts/gates/oar-zero-stale-scan.test.mjs',
  );
  for (const scriptFile of scriptFiles) {
    scanned.scriptFiles += 1;
    const text = readFileSync(join(root, scriptFile), 'utf8');
    if (
      scriptFile !== 'scripts/gates/oar-zero-stale-scan.mjs' &&
      text.includes(RETIRED_BUILD_STEPS_ROUTE)
    ) {
      violations.push({
        kind: 'scripts-stale-reference',
        sourceFile: scriptFile,
        path: RETIRED_BUILD_STEPS_ROUTE,
      });
    }
    for (const reference of new Set(extractScriptDocReferences(scriptFile, text))) {
      const fullPath = resolve(root, reference);
      if (!insideRoot(root, fullPath) || !existsSync(fullPath)) {
        violations.push({
          kind: 'scripts-stale-reference',
          sourceFile: scriptFile,
          path: reference,
        });
      }
    }
  }

  for (const skillFile of trackedFiles.filter((file) =>
    /^\.agents\/skills\/[^/]+\/SKILL\.md$/.test(file),
  )) {
    const fullPath = join(root, skillFile);
    if (!existsSync(fullPath)) continue;
    const text = readFileSync(fullPath, 'utf8');
    if (RETIRED_SKILL_HEADER.test(text)) {
      violations.push({
        kind: 'retired-skill-in-autoload',
        sourceFile: skillFile,
        path: skillFile,
      });
    }
  }

  if (existsSync(join(root, 'docs/README.md'))) {
    const indexSources = [
      ...trackedFiles.filter((file) => file === 'docs/README.md' || basename(file) === 'AGENTS.md'),
    ]
      .filter((file) => existsSync(join(root, file)))
      .map((file) => readFileSync(join(root, file), 'utf8'))
      .join('\n');
    for (const docFile of trackedFiles.filter(
      (file) => file.startsWith('docs/') && file.endsWith('.md') && file !== 'docs/README.md',
    )) {
      if (!existsSync(join(root, docFile))) continue;
      const relFromDocs = docFile.slice('docs/'.length);
      if (!indexSources.includes(docFile) && !indexSources.includes(relFromDocs)) {
        violations.push({
          kind: 'docs-unreachable',
          sourceFile: docFile,
          path: docFile,
        });
      }
    }
  }

  for (const docFile of trackedFiles.filter(
    (file) =>
      file.endsWith('.md') &&
      (file.startsWith('docs/architecture/') || file.startsWith('site/src/content/docs/')),
  )) {
    const fullPath = join(root, docFile);
    if (!existsSync(fullPath)) continue;
    const text = readFileSync(fullPath, 'utf8');
    if (text.includes('apps/server/src/services/')) {
      violations.push({
        kind: 'retired-server-services-doc-path',
        sourceFile: docFile,
        path: 'apps/server/src/services/',
      });
    }
  }

  return { ok: violations.length === 0, violations, warnings, scanned };
}

function evaluateStrict(areas, pathIntegrity) {
  const byArea = new Map(areas.map((area) => [area.area, area]));
  const checks = STRICT_CHECKS.map(({ area, detector }) => {
    const bucket = byArea.get(area)?.[detector] ?? { count: 0, files: [] };
    return {
      area,
      detector,
      count: bucket.count,
      files: bucket.files,
      ok: bucket.count === 0,
    };
  });
  for (const detector of PATH_INTEGRITY_KINDS) {
    const detailed = pathIntegrity.violations.filter((violation) => violation.kind === detector);
    checks.push({
      area: 'repo',
      detector,
      count: detailed.length,
      files: [...new Set(detailed.map((violation) => violation.sourceFile))].sort(),
      ok: detailed.length === 0,
    });
  }
  const violations = checks.filter((check) => !check.ok);
  return { ok: violations.length === 0, checks, violations };
}

export function scanZeroStale(root = ROOT) {
  const areas = AREAS.map((area) => scanArea(root, area));
  const totals = {
    areas: areas.length,
    filesScanned: areas.reduce((sum, area) => sum + area.filesScanned, 0),
    retiredEndpoints: areas.reduce((sum, area) => sum + area.retiredEndpoints.count, 0),
    legacyStepSymbols: areas.reduce((sum, area) => sum + area.legacyStepSymbols.count, 0),
    stepTableImports: areas.reduce((sum, area) => sum + area.stepTableImports.count, 0),
    stepTableQueries: areas.reduce((sum, area) => sum + area.stepTableQueries.count, 0),
    stepTableDefinitions: areas.reduce((sum, area) => sum + area.stepTableDefinitions.count, 0),
    legacyCoordinatorSymbols: areas.reduce(
      (sum, area) => sum + area.legacyCoordinatorSymbols.count,
      0,
    ),
    retiredRuntimeDeps: areas.reduce((sum, area) => sum + area.retiredRuntimeDeps.count, 0),
    retiredTerminology: areas.reduce((sum, area) => sum + area.retiredTerminology.count, 0),
  };
  const pathIntegrity = scanPathIntegrity(root);
  return { areas, totals, pathIntegrity, strict: evaluateStrict(areas, pathIntegrity) };
}

function printText(result) {
  const lines = [];
  for (const area of result.areas) {
    lines.push(area.area);
    for (const [key, label] of DETECTORS) {
      const bucket = area[key];
      const detail = bucket.count === 0 ? '0' : `${bucket.count} in ${bucket.files.length} file(s)`;
      lines.push(`  ${label}: ${detail}`);
    }
  }
  const { totals } = result;
  lines.push(
    `total: ${totals.filesScanned} files scanned | endpoints ${totals.retiredEndpoints} | ` +
      `legacy symbols ${totals.legacyStepSymbols} | step imports ${totals.stepTableImports} | ` +
      `step queries ${totals.stepTableQueries} | step definitions ${totals.stepTableDefinitions} | ` +
      `coordinator symbols ${totals.legacyCoordinatorSymbols} | retired deps ${totals.retiredRuntimeDeps} | retired terms ${totals.retiredTerminology}`,
  );
  if (result.pathIntegrity.ok) {
    lines.push(`path integrity: ${PATH_INTEGRITY_KINDS.length} check(s) hold`);
  } else {
    lines.push('path integrity: FAILED');
    for (const violation of result.pathIntegrity.violations) {
      lines.push(`  ${violation.kind}: ${violation.sourceFile} references ${violation.path}`);
    }
  }
  if ((result.pathIntegrity.warnings?.length ?? 0) > 0) {
    for (const warning of result.pathIntegrity.warnings) {
      lines.push(
        `path integrity warning: ${warning.kind}: ${warning.sourceFile} (${warning.path})`,
      );
    }
  }
  if (result.strict.ok) {
    lines.push(`strict: ${result.strict.checks.length} zero-hit guarantee(s) hold`);
  } else {
    lines.push('strict: FAILED');
    for (const violation of result.strict.violations) {
      lines.push(
        `  ${violation.area} ${violation.detector}: ${violation.count} hit(s) in ` +
          violation.files.join(', '),
      );
    }
  }
  process.stdout.write(`${lines.join('\n')}\n`);
}

function parseOptions(argv) {
  const rootIndex = argv.indexOf('--root');
  return {
    root: resolve(rootIndex === -1 ? ROOT : argv[rootIndex + 1]),
    json: argv.includes('--json'),
    strict: argv.includes('--strict'),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const { root, json, strict } = parseOptions(process.argv.slice(2));
  if (!existsSync(root)) {
    process.stderr.write(`oar-zero-stale-scan: root not found: ${root}\n`);
    process.exitCode = 2;
  } else {
    const result = scanZeroStale(root);
    if (json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else printText(result);
    if (strict && !result.strict.ok) process.exitCode = 1;
  }
}
