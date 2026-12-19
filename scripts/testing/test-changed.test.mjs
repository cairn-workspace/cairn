import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { scrubGitEnv } from './scrub-git-env.mjs';
import {
  buildReferencing,
  declaredIdentifiers,
  selectTests,
  selectTestsWithReport,
} from './test-changed.mjs';
import { makeTestTempDir, releaseTestTempDir } from './test-tmpdir.mjs';

const tests = [
  'apps/daemon/test/computer-rfb-server.test.ts',
  'apps/server/test/machine-computer.test.ts',
  'apps/server/test/coordinator-computer-tool-offers.test.ts',
  'apps/web/test/fleet-status.test.ts',
  'packages/shared/test/snapshot.test.ts',
  'apps/server/test/wire.test.ts',
  'apps/server/test/machine-wire.test.ts',
  'packages/shared/test/vocabulary.test.ts',
];

test('a changed test file is selected', () => {
  assert.deepEqual(selectTests(['apps/web/test/fleet-status.test.ts'], tests), [
    'apps/web/test/fleet-status.test.ts',
  ]);
});

test('a changed source file selects same-package tests whose name contains its basename', () => {
  assert.deepEqual(selectTests(['apps/daemon/src/computer/rfb-server.ts'], tests), [
    'apps/daemon/test/computer-rfb-server.test.ts',
  ]);
  assert.deepEqual(selectTests(['apps/server/src/services/machine-computer.ts'], tests), [
    'apps/server/test/machine-computer.test.ts',
    'apps/server/test/machine-wire.test.ts',
    'apps/server/test/wire.test.ts',
    'packages/shared/test/snapshot.test.ts',
    'packages/shared/test/vocabulary.test.ts',
  ]);
});

test('a shared protocol change runs the contract tests but does not fan out to every importer', () => {
  assert.deepEqual(selectTests(['packages/shared/src/protocol/computer.ts'], tests), [
    'apps/server/test/machine-wire.test.ts',
    'apps/server/test/wire.test.ts',
    'packages/shared/test/snapshot.test.ts',
    'packages/shared/test/vocabulary.test.ts',
  ]);
});

test('a server source change runs the route and schema contract tests', () => {
  assert.deepEqual(selectTests(['apps/server/src/routes-computers.ts'], tests), [
    'apps/server/test/machine-wire.test.ts',
    'apps/server/test/wire.test.ts',
    'packages/shared/test/snapshot.test.ts',
    'packages/shared/test/vocabulary.test.ts',
  ]);
});

const auditTests = [
  'apps/web/test/anti-slop-foundations.test.ts',
  'apps/web/test/brand-assets.test.ts',
  'apps/web/test/color-token-duplicates.test.ts',
  'apps/web/test/gallery-coverage.test.ts',
  'apps/web/test/i18n-coverage.test.ts',
  'apps/web/test/unslop-signs.test.ts',
  'apps/daemon/test/esbuild-bundle-guard.test.ts',
  'packages/shared/test/vocabulary.test.ts',
];

test('tree-scanning audit tests run when the scanned trees change', () => {
  for (const change of [
    'apps/web/src/i18n/en.js',
    'apps/web/src/styles/app.css',
    'apps/web/index.html',
  ])
    for (const audit of auditTests.filter((file) => file.startsWith('apps/web/')))
      assert.ok(selectTests([change], auditTests).includes(audit), `${change}: ${audit}`);
  assert.ok(
    selectTests(['scripts/brand/logo.mjs'], auditTests).includes(
      'apps/web/test/brand-assets.test.ts',
    ),
  );
  for (const buildFile of [
    'scripts/release/esbuild-bundle-guard.mjs',
    'apps/daemon/build.mjs',
    'apps/server/build.mjs',
    'apps/server/pi-rpc-build.mjs',
  ])
    assert.ok(
      selectTests([buildFile], auditTests).includes(
        'apps/daemon/test/esbuild-bundle-guard.test.ts',
      ),
      buildFile,
    );
  assert.ok(
    !selectTests(['apps/web/e2e/overlay-focus.spec.ts'], auditTests).includes(
      'apps/web/test/i18n-coverage.test.ts',
    ),
  );
});

test('docs and other packages select nothing', () => {
  assert.deepEqual(selectTests(['docs/design/real-screen-own-browser.md'], tests), []);
});

test('a deleted test file is not selected', () => {
  assert.deepEqual(selectTests(['apps/daemon/test/gone.test.ts'], tests), []);
});

test('a changed create_todo behavior selects the tests that exercise it without being named after the file', () => {
  const exercising = [
    'apps/server/test/mcp-entry.test.ts',
    'apps/server/test/coordinator/source-binding.test.ts',
    'apps/server/test/coordinator-source-binding.test.ts',
  ];
  const protocol = [
    'export const CHIEF_REMOTE_TOOLS = [',
    '  {',
    "    name: 'create_todo',",
    "    description: 'Create a todo',",
    '  },',
    '];',
  ].join('\n');
  assert.deepEqual(declaredIdentifiers(protocol, [4]), ['CHIEF_REMOTE_TOOLS', 'create_todo']);
  const referencing = (file) =>
    file === 'apps/server/src/services/coordinator-request.ts'
      ? exercising.map((candidate) => [candidate, 1])
      : [];
  const selected = selectTests(
    [
      'apps/server/src/services/coordinator-request.ts',
      'packages/shared/src/protocol/chief-tools.ts',
    ],
    [...tests, ...exercising],
    [],
    referencing,
  );
  for (const candidate of exercising) assert.equal(selected.includes(candidate), true);
});

test('a schema or migration change runs every old-database migration test', () => {
  const migrationTests = ['apps/server/test/research-retirement.test.ts'];
  for (const change of [
    'apps/server/src/db/schema.ts',
    'apps/server/drizzle/0184_machine_own_computer_enabled.sql',
  ])
    assert.deepEqual(
      selectTests([change], [...tests, ...migrationTests], migrationTests).includes(
        'apps/server/test/research-retirement.test.ts',
      ),
      true,
    );
});

test('buildReferencing scores matching tests in memory without spawning git per identifier', () => {
  const readCounts = new Map();
  const referencing = buildReferencing({
    readSource: () => 'export function buildPlanRoute() {}\nexport function unusedHelper() {}',
    diffFor: () => '',
    tests: ['apps/server/test/plan.test.ts', 'apps/server/test/other.test.ts'],
    readTest: (file) => {
      readCounts.set(file, (readCounts.get(file) ?? 0) + 1);
      return file.includes('plan') ? 'expect(buildPlanRoute()).toBeTruthy()' : 'unrelated';
    },
  });
  assert.deepEqual(referencing('apps/server/src/services/plan-route.ts'), [
    ['apps/server/test/plan.test.ts', 1],
  ]);
  assert.deepEqual(referencing('apps/server/src/services/plan-route.ts'), [
    ['apps/server/test/plan.test.ts', 1],
  ]);
  assert.equal(readCounts.get('apps/server/test/plan.test.ts'), 1);
});

test('a removed or deleted export selects the tests that still use it', () => {
  const tests = [
    'apps/server/test/legacy.test.ts',
    'apps/server/test/renamed.test.ts',
    'apps/server/test/other.test.ts',
  ];
  const bodies = {
    'apps/server/test/legacy.test.ts': 'import { legacyRoute } from "../src/routes/sample.js";',
    'apps/server/test/renamed.test.ts':
      'expect(keptHelper()).toBe(1); expect(goneModule()).toBe(1)',
    'apps/server/test/other.test.ts': 'unrelated',
  };
  const sources = { 'apps/server/src/routes/sample.ts': 'export function keptHelper() {}\n' };
  const diffs = {
    'apps/server/src/routes/sample.ts':
      '--- a/apps/server/src/routes/sample.ts\n+++ b/apps/server/src/routes/sample.ts\n@@ -1,2 +1 @@\n-export function legacyRoute() {}\n-export function keptHelper(a) {}\n+export function keptHelper() {}\n',
    'apps/server/src/gone.ts':
      '--- a/apps/server/src/gone.ts\n+++ /dev/null\n@@ -1 +0,0 @@\n-export const goneModule = () => 1;\n',
  };
  const referencing = buildReferencing({
    readSource: (file) => {
      if (!(file in sources)) throw new Error(`ENOENT ${file}`);
      return sources[file];
    },
    diffFor: (file) => diffs[file] ?? '',
    tests,
    readTest: (file) => bodies[file],
  });
  const selected = selectTests(
    ['apps/server/src/routes/sample.ts', 'apps/server/src/gone.ts'],
    tests,
    [],
    referencing,
  );
  assert.equal(selected.includes('apps/server/test/legacy.test.ts'), true);
  assert.equal(selected.includes('apps/server/test/renamed.test.ts'), true);
  assert.equal(selected.includes('apps/server/test/other.test.ts'), false);
});

test('a source change selects the audits that walk its whole source tree', () => {
  const audits = [
    'apps/server/test/module-state-scope.test.ts',
    'apps/server/test/server-dedupe-guards.test.ts',
  ];
  for (const changed of ['apps/server/src/services/x.ts', 'apps/daemon/src/y.ts'])
    for (const audit of audits)
      assert.equal(selectTests([changed], audits).includes(audit), true, `${changed} -> ${audit}`);
  const webAudits = [
    'apps/web/test/icon-stroke.test.ts',
    'apps/web/test/message-single-path.test.ts',
    'apps/daemon/test/step-attribution.test.ts',
  ];
  assert.deepEqual(selectTests(['apps/web/src/a.tsx'], webAudits), webAudits.slice(0, 2));
  assert.deepEqual(selectTests(['apps/daemon/src/y.ts'], webAudits), [webAudits[2]]);
});

test('stem matching prioritizes exact filename match and caps broad fan-out', () => {
  const manyRunnerTests = [
    ...Array.from(
      { length: 12 },
      (_, i) => `apps/daemon/test/runner-extra-${String(i).padStart(2, '0')}.test.ts`,
    ),
    'apps/daemon/test/runner.test.ts',
  ];
  const report = selectTestsWithReport(['apps/daemon/src/runner.ts'], manyRunnerTests);
  assert.equal(report.selected.length, 8);
  assert.equal(report.selected.includes('apps/daemon/test/runner.test.ts'), true);
  assert.equal(report.dropped.length, 5);
});

const FAILING_PNPM = '#!/bin/sh\necho "vitest started: $*"\nexit 1\n';
const reportingPnpm = (onFailure = '') => `#!/bin/sh
echo "vitest started: $*"
status=passed
case "$*" in *i18n-coverage*) status=failed; ${onFailure} ;; esac
for arg in "$@"; do
  case "$arg" in
    --outputFile=*) printf '{"testResults":[{"name":"%s/%s","status":"%s"}]}' "$PWD" "$4" "$status" >"\${arg#--outputFile=}" ;;
  esac
done
[ "$status" = passed ]
`;
const REPORTING_PNPM = reportingPnpm();

function runOnMachineWithoutHeavyRuns(
  testFiles,
  {
    base = 'refs/remotes/origin/main',
    args = [],
    pnpm = FAILING_PNPM,
    extraEnv = {},
    ignoredFiles = {},
  } = {},
) {
  const root = makeTestTempDir('test-changed-local-');
  const env = scrubGitEnv({ ...process.env });
  for (const name of ['CI', 'CAIRN_MINI_TEST', 'CAIRN_LOCAL_HEAVY', 'CAIRN_TEST_CHANGED_JSON_OUT'])
    delete env[name];
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.invalid',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: root, env },
    );
  try {
    git('init', '-q');
    writeFileSync(join(root, '.gitignore'), 'bin/\nreport.json*\n');
    mkdirSync(join(root, 'apps/server/test'), { recursive: true });
    writeFileSync(join(root, 'apps/server/test/migration.test.ts'), 'migrateUpTo(1);\n');
    git('add', '.gitignore', 'apps/server/test/migration.test.ts');
    git('commit', '-qm', 'base');
    git('update-ref', base, 'HEAD');
    mkdirSync(join(root, 'apps/web/test'), { recursive: true });
    for (const name of testFiles) writeFileSync(join(root, 'apps/web/test', name), 'export {};\n');
    for (const [name, content] of Object.entries(ignoredFiles))
      writeFileSync(join(root, name), content);
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin/pnpm'), pnpm);
    chmodSync(join(root, 'bin/pnpm'), 0o755);
    const run = spawnSync(
      process.execPath,
      [join(import.meta.dirname, 'test-changed.mjs'), ...args],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...env,
          ...extraEnv,
          PATH: `${join(root, 'bin')}${delimiter}${env.PATH}`,
          CAIRN_HEAVY_GATE_BYPASS: '1',
        },
      },
    );
    const started = [...run.stdout.matchAll(/^vitest started: exec vitest run (.+)$/gm)].map(
      (match) => match[1],
    );
    const reportPath = join(root, 'report.json');
    return {
      ...run,
      started,
      root,
      report: existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : null,
      leftovers: readdirSync(root).filter((name) => name.startsWith('report.json.')),
    };
  } finally {
    releaseTestTempDir(root);
  }
}

test('a machine that refuses multi-file runs runs each source-scanning audit alone and is red when one fails', () => {
  const run = runOnMachineWithoutHeavyRuns(['i18n-coverage.test.ts', 'unslop-signs.test.ts']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.deepEqual(run.started, [
    'apps/web/test/i18n-coverage.test.ts',
    'apps/web/test/unslop-signs.test.ts',
  ]);
  assert.match(run.stdout, /test:changed: 2 of 2 file\(s\) failed/);
});

test('that machine names the audit that failed and still runs the ones after it', () => {
  const run = runOnMachineWithoutHeavyRuns(
    ['gallery-coverage.test.ts', 'i18n-coverage.test.ts', 'unslop-signs.test.ts'],
    { pnpm: REPORTING_PNPM },
  );
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.equal(run.started.length, 3);
  assert.match(
    run.stdout,
    /test:changed: 1 of 3 file\(s\) failed\napps\/web\/test\/i18n-coverage\.test\.ts\n/,
  );
});

test('that machine is green when every source-scanning audit passes', () => {
  const run = runOnMachineWithoutHeavyRuns(['gallery-coverage.test.ts', 'unslop-signs.test.ts'], {
    pnpm: REPORTING_PNPM,
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.equal(run.started.length, 2);
});

test('that machine leaves related files that are not source scans to CI and says which', () => {
  const run = runOnMachineWithoutHeavyRuns(
    ['a-first.test.ts', 'b-second.test.ts', 'unslop-signs.test.ts'],
    { pnpm: REPORTING_PNPM },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(run.started, ['apps/web/test/unslop-signs.test.ts']);
  assert.match(
    run.stdout,
    /CI runs the other 2 file\(s\)[^\n]*\napps\/web\/test\/a-first\.test\.ts\napps\/web\/test\/b-second\.test\.ts\n/,
  );
});

test('that machine runs nothing and stays green when no related file is a source scan', () => {
  const run = runOnMachineWithoutHeavyRuns(['one.test.ts', 'two.test.ts']);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.deepEqual(run.started, []);
  assert.match(run.stdout, /CI runs the other 2 file\(s\)/);
});

test('the per-file reports of that machine reach the last-failed cache as one report', () => {
  const run = runOnMachineWithoutHeavyRuns(['i18n-coverage.test.ts', 'unslop-signs.test.ts'], {
    pnpm: REPORTING_PNPM,
    extraEnv: { CAIRN_TEST_CHANGED_JSON_OUT: 'report.json' },
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.deepEqual(
    run.report.testResults.map((suite) => [suite.name.match(/apps\/.*/)?.[0], suite.status]),
    [
      ['apps/web/test/i18n-coverage.test.ts', 'failed'],
      ['apps/web/test/unslop-signs.test.ts', 'passed'],
    ],
  );
  assert.deepEqual(run.leftovers, []);
});

test('a report left by an earlier killed run does not reach the last-failed cache', () => {
  const run = runOnMachineWithoutHeavyRuns(['i18n-coverage.test.ts', 'unslop-signs.test.ts'], {
    pnpm: reportingPnpm('exit 1'),
    extraEnv: { CAIRN_TEST_CHANGED_JSON_OUT: 'report.json' },
    ignoredFiles: {
      'report.json.0': JSON.stringify({
        testResults: [{ name: 'apps/web/test/unslop-signs.test.ts', status: 'failed' }],
      }),
    },
  });
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.deepEqual(
    run.report.testResults.map((suite) => [suite.name.match(/apps\/.*/)?.[0], suite.status]),
    [['apps/web/test/unslop-signs.test.ts', 'passed']],
  );
});

test('a single related test file still runs on that machine', () => {
  const run = runOnMachineWithoutHeavyRuns(['one.test.ts']);
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.deepEqual(run.started, ['apps/web/test/one.test.ts']);
});

test('a machine allowed to run heavy work still runs every related file in one Vitest run', () => {
  for (const name of ['CI', 'CAIRN_MINI_TEST', 'CAIRN_LOCAL_HEAVY']) {
    const run = runOnMachineWithoutHeavyRuns(['one.test.ts', 'unslop-signs.test.ts'], {
      extraEnv: { [name]: '1' },
    });
    assert.equal(run.status, 1, name + run.stdout + run.stderr);
    assert.deepEqual(
      run.started,
      ['apps/web/test/one.test.ts apps/web/test/unslop-signs.test.ts'],
      name,
    );
  }
});

test('a base ref given as the first argument is the one compared against', () => {
  const run = runOnMachineWithoutHeavyRuns(['one.test.ts', 'two.test.ts'], {
    base: 'refs/heads/release-base',
    args: ['release-base'],
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /test:changed: 2 file\(s\)/);
});
