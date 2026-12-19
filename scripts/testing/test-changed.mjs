import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { acquireSlot, leaseEnv } from './heavy-slots.mjs';
import { heavyRunAuthorized } from './test-admission.mjs';

const TEST_FILE = /^(apps|packages)\/[^/]+\/test\/.+\.test\.(ts|tsx|mts|mjs)$/;
const SOURCE_FILE = /^((apps|packages)\/[^/]+)\/src\/.+\.(ts|tsx|mts)$/;
const BUDGET_MS = 10 * 60_000;
const CONTRACT_SOURCES = /^(packages\/shared\/src|apps\/server\/src)\//;
const SCHEMA_CHANGE = /^apps\/server\/(drizzle\/|src\/db\/schema\.ts$)/;
const PROTOCOL_FILE = /^packages\/shared\/src\/protocol\//;
const EXPORT_DECLARATION =
  /^export\s+(?:declare\s+)?(?:async\s+)?(?:function\*?|const|class|type|interface|enum)\s+([A-Za-z_$][\w$]*)/;
const TOOL_NAME_LITERAL = /\bname:\s*['"]([a-z][a-z0-9_]*)['"]/;
const MIN_IDENTIFIER_LENGTH = 5;
const MAX_REFERENCING_TESTS = 40;
const MAX_STEM_MATCHES = 8;
const IDENTIFIER_TOKEN = /[A-Za-z_$][\w$]{4,}/g;
const CONTRACT_TESTS = [
  'packages/shared/test/snapshot.test.ts',
  'apps/server/test/wire.test.ts',
  'packages/shared/test/vocabulary.test.ts',
  'apps/server/test/machine-wire.test.ts',
];
const AUDIT_TESTS = [
  [
    /^apps\/web\/(?!test\/|e2e\/)/,
    [
      'apps/web/test/anti-slop-foundations.test.ts',
      'apps/web/test/brand-assets.test.ts',
      'apps/web/test/color-token-duplicates.test.ts',
      'apps/web/test/gallery-coverage.test.ts',
      'apps/web/test/i18n-coverage.test.ts',
      'apps/web/test/unslop-signs.test.ts',
    ],
  ],
  [
    /^apps\/web\/src\//,
    ['apps/web/test/icon-stroke.test.ts', 'apps/web/test/message-single-path.test.ts'],
  ],
  [/^apps\/(daemon\/src|server\/src\/services)\//, ['apps/daemon/test/step-attribution.test.ts']],
  [
    /^apps\/(server|daemon)\/src\//,
    [
      'apps/server/test/module-state-scope.test.ts',
      'apps/server/test/server-dedupe-guards.test.ts',
    ],
  ],
  [
    /^apps\/server\/(src|drizzle)\//,
    [
      'apps/server/test/deleted-tables-unreferenced.test.ts',
      'apps/server/test/merge-gate-imports.test.ts',
    ],
  ],
  [/^scripts\/brand\//, ['apps/web/test/brand-assets.test.ts']],
  [
    /^(?:scripts\/release\/esbuild-bundle-guard\.|apps\/(?:daemon\/build|server\/(?:build|build-info-resolve|pi-rpc-build))\.mjs$)/,
    ['apps/daemon/test/esbuild-bundle-guard.test.ts'],
  ],
];
const TREE_CHECK_TESTS = new Set([
  ...CONTRACT_TESTS,
  ...AUDIT_TESTS.flatMap(([, tests]) => tests),
  'apps/server/test/schema.test.ts',
]);

export function declaredIdentifiers(content, changedLines = null) {
  const lines = content.split('\n');
  const identifiers = new Set();
  const nearestBefore = (pattern, line) => {
    for (let index = Math.min(line, lines.length) - 1; index >= 0; index--) {
      const match = pattern.exec(lines[index]);
      if (match) return match[1];
    }
    return null;
  };
  if (changedLines === null) {
    for (const line of lines) {
      const match = EXPORT_DECLARATION.exec(line);
      if (match) identifiers.add(match[1]);
    }
    return [...identifiers].filter((id) => id.length >= MIN_IDENTIFIER_LENGTH);
  }
  for (const line of changedLines) {
    const exported = nearestBefore(EXPORT_DECLARATION, line);
    if (exported) identifiers.add(exported);
    const tool = nearestBefore(TOOL_NAME_LITERAL, line);
    if (tool) identifiers.add(tool);
  }
  return [...identifiers].filter((id) => id.length >= MIN_IDENTIFIER_LENGTH);
}

export function selectTests(changed, tests, migrationTests = [], referencing = () => []) {
  return selectTestsWithReport(changed, tests, migrationTests, referencing).selected;
}

export function selectTestsWithReport(changed, tests, migrationTests = [], referencing = () => []) {
  const known = new Set(tests);
  const picked = new Set();
  const stemOverflow = new Set();
  const referenceScores = new Map();
  for (const file of changed) {
    for (const [pattern, audit] of AUDIT_TESTS)
      if (pattern.test(file)) for (const test of audit) if (known.has(test)) picked.add(test);
    if (SCHEMA_CHANGE.test(file))
      for (const migration of migrationTests) if (known.has(migration)) picked.add(migration);
    if (TEST_FILE.test(file)) {
      if (known.has(file)) picked.add(file);
      continue;
    }
    const source = SOURCE_FILE.exec(file);
    if (!source) continue;
    if (CONTRACT_SOURCES.test(file))
      for (const contract of CONTRACT_TESTS) if (known.has(contract)) picked.add(contract);
    for (const [candidate, score] of referencing(file))
      if (known.has(candidate))
        referenceScores.set(candidate, (referenceScores.get(candidate) ?? 0) + score);
    const pkg = source[1];
    if (pkg === 'packages/shared') continue;
    const stem = basename(file).replace(/\.(ts|tsx|mts)$/, '');
    if (stem === 'index') continue;
    const stemMatches = tests
      .filter(
        (candidate) => candidate.startsWith(`${pkg}/test/`) && basename(candidate).includes(stem),
      )
      .sort((a, b) => {
        const aExact = basename(a).startsWith(`${stem}.test.`);
        const bExact = basename(b).startsWith(`${stem}.test.`);
        if (aExact !== bExact) return aExact ? -1 : 1;
        return a.localeCompare(b);
      });
    for (const candidate of stemMatches.slice(0, MAX_STEM_MATCHES)) picked.add(candidate);
    for (const candidate of stemMatches.slice(MAX_STEM_MATCHES)) stemOverflow.add(candidate);
  }
  const extra = [...referenceScores]
    .filter(([candidate]) => !picked.has(candidate))
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([candidate]) => candidate);
  const room = Math.max(0, MAX_REFERENCING_TESTS - picked.size);
  for (const candidate of extra.slice(0, room)) picked.add(candidate);
  const dropped = [
    ...new Set([...extra.slice(room), ...[...stemOverflow].filter((file) => !picked.has(file))]),
  ].sort();
  return { selected: [...picked].sort(), dropped };
}

function changedLinesOf(diffText) {
  const lines = [];
  for (const match of diffText.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(match[1]);
    const count = match[2] === undefined ? 1 : Number(match[2]);
    for (let line = start; line < start + Math.max(count, 1); line++) lines.push(line);
  }
  return lines;
}

export function removedIdentifiers(diffText, content) {
  const removed = new Set();
  for (const line of diffText.split('\n')) {
    if (!line.startsWith('-') || line.startsWith('---')) continue;
    const declared = EXPORT_DECLARATION.exec(line.slice(1).trim());
    if (declared && declared[1].length >= MIN_IDENTIFIER_LENGTH) removed.add(declared[1]);
    const tool = TOOL_NAME_LITERAL.exec(line);
    if (tool && tool[1].length >= MIN_IDENTIFIER_LENGTH) removed.add(tool[1]);
  }
  const still = new Set(content.match(IDENTIFIER_TOKEN) ?? []);
  return [...removed].filter((identifier) => !still.has(identifier));
}

export function buildReferencing({
  readSource,
  diffFor,
  tests,
  readTest = (file) => readFileSync(file, 'utf8'),
}) {
  const known = new Set(tests);
  let tokenIndex = null;
  const indexOf = () => {
    if (tokenIndex !== null) return tokenIndex;
    tokenIndex = new Map();
    for (const file of tests) {
      if (!known.has(file)) continue;
      let body;
      try {
        body = readTest(file);
      } catch {
        continue;
      }
      const tokens = new Set(body.match(IDENTIFIER_TOKEN) ?? []);
      for (const token of tokens) {
        let hits = tokenIndex.get(token);
        if (hits === undefined) {
          hits = [];
          tokenIndex.set(token, hits);
        }
        hits.push(file);
      }
    }
    return tokenIndex;
  };
  return (file) => {
    if (!SOURCE_FILE.test(file) || basename(file).startsWith('index.')) return [];
    let content;
    try {
      content = readSource(file);
    } catch {
      content = '';
    }
    let diff;
    try {
      diff = diffFor(file);
    } catch {
      diff = '';
    }
    const hunks = PROTOCOL_FILE.test(file) ? changedLinesOf(diff) : null;
    const identifiers = [
      ...(content === '' ? [] : declaredIdentifiers(content, hunks?.length ? hunks : null)),
      ...removedIdentifiers(diff, content),
    ];
    if (identifiers.length === 0) return [];
    const index = indexOf();
    const scores = new Map();
    for (const identifier of new Set(identifiers)) {
      for (const hit of index.get(identifier) ?? []) {
        scores.set(hit, (scores.get(hit) ?? 0) + 1);
      }
    }
    return [...scores];
  };
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8' }).split('\n').filter(Boolean);
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const commitAt = args.indexOf('--commit');
  const commit = commitAt === -1 ? null : args[commitAt + 1];
  const commitValueAt = commitAt === -1 ? -1 : commitAt + 1;
  const positional = args.filter((arg, index) => !arg.startsWith('--') && index !== commitValueAt);
  let changed;
  let readSource;
  let diffFor;
  if (commit) {
    changed = git(['diff', '--name-only', `${commit}^`, commit]);
    readSource = (file) => execFileSync('git', ['show', `${commit}:${file}`], { encoding: 'utf8' });
    diffFor = (file) =>
      execFileSync('git', ['diff', '-U0', `${commit}^`, commit, '--', file], { encoding: 'utf8' });
  } else {
    const base = positional[0] ?? 'origin/main';
    const mergeBase = execFileSync('git', ['merge-base', base, 'HEAD'], {
      encoding: 'utf8',
    }).trim();
    changed = [
      ...git(['diff', '--name-only', mergeBase]),
      ...git(['ls-files', '--others', '--exclude-standard']),
    ];
    readSource = (file) => readFileSync(file, 'utf8');
    diffFor = (file) =>
      execFileSync('git', ['diff', '-U0', mergeBase, '--', file], { encoding: 'utf8' });
  }
  const tests = git([
    'ls-files',
    '--cached',
    '--others',
    '--exclude-standard',
    'apps',
    'packages',
  ]).filter((file) => TEST_FILE.test(file));
  const migrationTests = git(['grep', '-l', 'migrateUpTo(', '--', 'apps/server/test']).filter(
    (file) => TEST_FILE.test(file),
  );
  const referencing = buildReferencing({ readSource, diffFor, tests });
  const { selected, dropped } = selectTestsWithReport(changed, tests, migrationTests, referencing);
  if (dropped.length > 0)
    console.log(
      `test:changed: ${dropped.length} referencing file(s) dropped to stay within budget; CI runs them\n${dropped.join('\n')}`,
    );
  if (dryRun) {
    console.log(`test:changed: ${selected.length} file(s)\n${selected.join('\n')}`);
    return;
  }
  if (selected.length === 0) {
    console.log('test:changed: no related test files; CI runs the full suite');
    return;
  }
  console.log(`test:changed: ${selected.length} file(s)\n${selected.join('\n')}`);
  const together = selected.length === 1 || heavyRunAuthorized();
  const runs = together
    ? [selected]
    : selected.filter((file) => TREE_CHECK_TESTS.has(file)).map((file) => [file]);
  if (!together) {
    const left = selected.filter((file) => !TREE_CHECK_TESTS.has(file));
    if (left.length > 0)
      console.log(
        `test:changed: this machine runs one test file at a time, so only the source-scanning audit and contract tests run here; CI runs the other ${left.length} file(s). To run them before pushing, use a test host (CAIRN_PREFLIGHT_GATE_WRAPPER for preflight) or set CAIRN_LOCAL_HEAVY=1.\n${left.join('\n')}`,
      );
    if (runs.length === 0) return;
  }
  const env =
    process.platform === 'darwin' && !process.env.CAIRN_TEST_TEMP_ROOT
      ? { ...process.env, CAIRN_TEST_TEMP_ROOT: '/tmp' }
      : process.env;
  const lease = await acquireSlot({ label: 'test:changed' });
  const deadline = Date.now() + BUDGET_MS;
  const reportOut = process.env.CAIRN_TEST_CHANGED_JSON_OUT;
  const partReports = [];
  const failed = [];
  let exitCode = 0;
  for (const [index, files] of runs.entries()) {
    const report = reportOut && runs.length > 1 ? `${reportOut}.${index}` : reportOut;
    if (report && report !== reportOut) {
      rmSync(report, { force: true });
      partReports.push(report);
    }
    const result = await runVitest(files, report, leaseEnv(lease, env), deadline);
    if (result === 0) continue;
    failed.push(...files);
    exitCode ||= result === 'over-budget' ? 1 : result;
    if (result === 'over-budget') {
      console.error(
        `test:changed: over the ${BUDGET_MS / 60_000}-minute budget; stopped. Run the slow file alone and fix it.`,
      );
      break;
    }
  }
  if (partReports.length > 0) mergeReports(partReports, reportOut);
  if (runs.length > 1 && failed.length > 0)
    console.log(
      `test:changed: ${failed.length} of ${runs.length} file(s) failed\n${failed.join('\n')}`,
    );
  process.exit(exitCode);
}

function mergeReports(reports, out) {
  const testResults = [];
  for (const report of reports) {
    try {
      testResults.push(...(JSON.parse(readFileSync(report, 'utf8')).testResults ?? []));
    } catch (error) {
      console.log(`test:changed: no JSON report from ${report}: ${error.message}`);
    }
    rmSync(report, { force: true });
  }
  writeFileSync(out, JSON.stringify({ testResults }));
}

function runVitest(files, reportOut, env, deadline) {
  const args = ['exec', 'vitest', 'run', ...files];
  if (reportOut) args.push('--reporter=default', '--reporter=json', `--outputFile=${reportOut}`);
  const child = spawn('pnpm', args, { stdio: 'inherit', env });
  return new Promise((resolve) => {
    let overBudget = false;
    const timer = setTimeout(
      () => {
        overBudget = true;
        child.kill('SIGTERM');
      },
      Math.max(0, deadline - Date.now()),
    );
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      resolve(overBudget ? 'over-budget' : signal ? 1 : (code ?? 1));
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await main();
