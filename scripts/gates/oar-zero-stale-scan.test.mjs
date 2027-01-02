import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, test } from 'node:test';
import { makeTestTempDir, releaseTestTempDir } from '../testing/test-tmpdir.mjs';

const script = resolve(import.meta.dirname, 'oar-zero-stale-scan.mjs');
const roots = [];

function fixture(files) {
  const root = makeTestTempDir('oar-zero-stale-scan-');
  roots.push(root);
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}

function run(root, args = []) {
  try {
    const stdout = execFileSync(process.execPath, [script, '--root', root, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { status: 0, stdout };
  } catch (error) {
    return { status: error.status, stdout: error.stdout, stderr: error.stderr };
  }
}

function json(root, args = []) {
  const result = run(root, ['--json', ...args]);
  return { ...result, body: JSON.parse(result.stdout) };
}

function area(body, name) {
  return body.areas.find((entry) => entry.area === name);
}

function mergeGatePaths(overrides = {}) {
  return JSON.stringify({
    autoMerge: [],
    protected: [],
    humanQueue: {},
    mergeGateSource: [],
    limits: { maxLines: 800, maxFiles: 40, maxQueueFiles: 3000, maxLinesEachWay: 8000 },
    ...overrides,
  });
}

afterEach(() => {
  for (const root of roots.splice(0)) releaseTestTempDir(root);
});

describe('oar zero-stale scan', () => {
  test('counts retired endpoints, legacy symbols, step imports, queries and definitions', () => {
    const root = fixture({
      'apps/server/test/machine.test.ts': [
        "const claim = '/api/machine/tasks/claim';",
        "const done = '/api/machine/done/' + id;",
        "const upload = '/api/machine/upload-urls';",
      ].join('\n'),
      'apps/server/src/services/legacy.ts': [
        "import { build, step, stepQuota } from '../db/schema.js';",
        'const rows = db.select().from(step).where(eq(step.id, id));',
        "const table = 'step_quota';",
        "const queue = 'queued_message';",
      ].join('\n'),
      'apps/server/src/db/schema/imports.ts': [
        'import {',
        '  build,',
        '  step,',
        "} from '../schema.js';",
      ].join('\n'),
      'apps/server/src/db/schema/definition.ts': [
        'export const step = sqliteTable(',
        "  'step',",
        '  { id: text("id") },',
        ');',
      ].join('\n'),
      'apps/server/src/services/raw.ts': [
        'const rows = sql`select * from step where id = ?`;',
        'const one = db.insert(step).values({ id });',
      ].join('\n'),
    });

    const { status, body } = json(root);
    assert.equal(status, 0);

    const serverTest = area(body, 'apps/server/test');
    assert.equal(serverTest.retiredEndpoints.count, 3);
    assert.deepEqual(serverTest.retiredEndpoints.files, ['apps/server/test/machine.test.ts']);

    const serverSrc = area(body, 'apps/server/src');
    assert.equal(serverSrc.legacyStepSymbols.count, 3);
    assert.equal(serverSrc.legacyStepSymbols.bySymbol.step_quota, 1);
    assert.equal(serverSrc.legacyStepSymbols.bySymbol.stepQuota, 1);
    assert.equal(serverSrc.legacyStepSymbols.bySymbol.queued_message, 1);
    assert.equal(serverSrc.stepTableImports.count, 2);
    assert.deepEqual(serverSrc.stepTableImports.files, [
      'apps/server/src/db/schema/imports.ts',
      'apps/server/src/services/legacy.ts',
    ]);
    assert.equal(serverSrc.stepTableQueries.count, 3);
    assert.equal(serverSrc.stepTableDefinitions.count, 1);
    assert.deepEqual(serverSrc.stepTableDefinitions.files, [
      'apps/server/src/db/schema/definition.ts',
    ]);
  });

  test('ignores non-source files, dependency folders and historical drizzle migrations', () => {
    const root = fixture({
      'apps/server/src/notes.md': "'/api/machine/tasks/claim' 'step_usage'",
      'apps/server/src/node_modules/pkg/index.ts': "'/api/machine/steer'",
      'apps/server/drizzle/0310_retire_step_tables.ts': "'/api/machine/stop' 'step_quota'",
      'apps/server/src/live.ts': 'export const ok = true;\n',
    });

    const { body } = json(root);
    assert.equal(body.totals.retiredEndpoints, 0);
    assert.equal(body.totals.legacyStepSymbols, 0);
    assert.equal(area(body, 'apps/server/src').filesScanned, 1);
  });

  test('--strict passes when only non-guaranteed areas still have stale references', () => {
    const root = fixture({
      'apps/server/test/old.test.ts': "const quota = 'step_quota';\n",
      'apps/server/src/legacy.ts': 'export const ok = true;\n',
      'apps/server/src/db/schema-generation.ts': [
        "import { sqliteTable, text } from 'drizzle-orm/sqlite-core';",
        "export const step = sqliteTable('step', { id: text('id') });",
      ].join('\n'),
      'integration/flow.test.ts': "const flow = 'ok';\n",
      'eval/journey.ts': 'const claimed = null;\n',
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 0);
    assert.equal(body.strict.ok, true);
    assert.equal(area(body, 'apps/server/src').stepTableDefinitions.count, 1);
    assert.equal(area(body, 'apps/server/src').legacyStepSymbols.count, 0);
    assert.equal(body.strict.checks.length, 38);
    assert.deepEqual(
      body.strict.checks.map((check) => `${check.area}:${check.detector}:${check.ok}`),
      [
        'apps/server/src:retiredEndpoints:true',
        'apps/server/src:legacyStepSymbols:true',
        'apps/server/src:stepTableImports:true',
        'apps/server/src:stepTableQueries:true',
        'apps/server/src:legacyCoordinatorSymbols:true',
        'apps/server/src:retiredRuntimeDeps:true',
        'apps/server/test:retiredEndpoints:true',
        'apps/server/test:stepTableImports:true',
        'apps/server/test:retiredRuntimeDeps:true',
        'apps/daemon/src:retiredEndpoints:true',
        'apps/daemon/src:stepTableImports:true',
        'apps/daemon/src:legacyCoordinatorSymbols:true',
        'apps/daemon/src:retiredRuntimeDeps:true',
        'integration:retiredEndpoints:true',
        'integration:stepTableImports:true',
        'integration:stepTableQueries:true',
        'integration:legacyCoordinatorSymbols:true',
        'integration:retiredRuntimeDeps:true',
        'eval:retiredEndpoints:true',
        'eval:legacyStepSymbols:true',
        'eval:stepTableImports:true',
        'eval:stepTableQueries:true',
        'eval:stepTableDefinitions:true',
        'eval:legacyCoordinatorSymbols:true',
        'eval:retiredRuntimeDeps:true',
        'packages/oar-runtime/src:retiredRuntimeDeps:true',
        'apps/server/src:retiredTerminology:true',
        'apps/daemon/src:retiredTerminology:true',
        'integration:retiredTerminology:true',
        'eval:retiredTerminology:true',
        'packages/oar-runtime/src:retiredTerminology:true',
        'repo:agents-md-path:true',
        'repo:merge-gate-exact-path:true',
        'repo:merge-gate-empty-glob:true',
        'repo:scripts-stale-reference:true',
        'repo:retired-skill-in-autoload:true',
        'repo:docs-unreachable:true',
        'repo:retired-server-services-doc-path:true',
      ],
    );
  });

  test('--strict fails on a retired endpoint reintroduced under apps/server/test', () => {
    const root = fixture({
      'apps/server/test/old.test.ts': "fetch('/api/machine/tasks/claim');\n",
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.equal(body.strict.ok, false);
    assert.equal(body.strict.checks.length, 38);
    assert.deepEqual(body.strict.violations, [
      {
        area: 'apps/server/test',
        detector: 'retiredEndpoints',
        count: 1,
        files: ['apps/server/test/old.test.ts'],
        ok: false,
      },
    ]);
  });

  test('--strict fails on a retired step-table import reintroduced under apps/server/test', () => {
    const root = fixture({
      'apps/server/test/old.test.ts': "import { step, stepQuota } from '../src/db/schema.js';\n",
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.equal(body.strict.ok, false);
    assert.equal(body.strict.checks.length, 38);
    assert.deepEqual(body.strict.violations, [
      {
        area: 'apps/server/test',
        detector: 'stepTableImports',
        count: 1,
        files: ['apps/server/test/old.test.ts'],
        ok: false,
      },
    ]);
  });

  test('--strict fails on a retired endpoint under apps/server/src', () => {
    const root = fixture({
      'apps/server/src/routes/index.ts': "app.post('/api/machine/done/:id', handler);\n",
    });

    const { status, stdout, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.equal(body.strict.ok, false);
    assert.deepEqual(body.strict.violations, [
      {
        area: 'apps/server/src',
        detector: 'retiredEndpoints',
        count: 1,
        files: ['apps/server/src/routes/index.ts'],
        ok: false,
      },
    ]);
    assert.match(stdout, /"strict"/);
  });

  test('--strict fails when apps/server/src reintroduces step imports or queries', () => {
    const cases = [
      ['stepTableImports', "import { step } from '../db/schema.js';\n", ['stepTableImports']],
      ['stepTableImports', "import step from '../db/schema.js';\n", ['stepTableImports']],
      [
        'stepTableImports',
        "import { stepQuota } from '../db/schema.js';\n",
        ['legacyStepSymbols', 'stepTableImports'],
      ],
      ['stepTableQueries', 'const rows = db.select().from(step);\n', ['stepTableQueries']],
      [
        'stepTableQueries',
        'const rows = sql`select * from step where id = ?`;\n',
        ['stepTableQueries'],
      ],
      [
        'stepTableQueries',
        'const rows = db.select().from(stepSchedule);\n',
        ['legacyStepSymbols', 'stepTableQueries'],
      ],
      [
        'stepTableQueries',
        'const rows = tx.insert(stepSkillInjection).values({ stepId, skillInjection });\n',
        ['legacyStepSymbols', 'stepTableQueries'],
      ],
    ];

    for (const [detector, body, expectedDetectors] of cases) {
      const root = fixture({ 'apps/server/src/legacy.ts': body });
      const result = json(root, ['--strict']);
      assert.equal(result.status, 1, detector);
      assert.equal(result.body.strict.ok, false, detector);
      assert.deepEqual(
        result.body.strict.violations.map((violation) => violation.detector),
        expectedDetectors,
        detector,
      );
      for (const violation of result.body.strict.violations) {
        assert.equal(violation.area, 'apps/server/src', detector);
      }
    }
  });

  test('--strict fails on a retired steerPending symbol reintroduced under apps/server/src', () => {
    const cases = [
      [
        'apps/server/src/routes/conversations.ts',
        'apps/server/src',
        'const steerPending: unknown[] = [];\n',
      ],
    ];

    for (const [path, areaName, body] of cases) {
      const root = fixture({ [path]: body });
      const result = json(root, ['--strict']);
      assert.equal(result.status, 1, path);
      assert.equal(result.body.strict.ok, false, path);
      assert.equal(result.body.strict.violations.length, 1, path);
      assert.equal(result.body.strict.violations[0].area, areaName, path);
      assert.equal(result.body.strict.violations[0].detector, 'legacyStepSymbols', path);
      assert.deepEqual(result.body.strict.violations[0].files, [path], path);
    }
  });

  test('counts camelCase retired symbols in imports, queries and definitions', () => {
    const root = fixture({
      'apps/server/src/legacy.ts': [
        "import { stepQuota, stepScheduleOutcome } from '../db/schema.js';",
        'const quota = db.select().from(stepQuota);',
        'const outcome = db.select().from(stepScheduleOutcome);',
        "export const stepRoute = sqliteTable('step_route', { id: text('id') });",
      ].join('\n'),
    });

    const { body } = json(root);
    const serverSrc = area(body, 'apps/server/src');
    assert.equal(serverSrc.stepTableImports.count, 1);
    assert.equal(serverSrc.stepTableQueries.count, 2);
    assert.equal(serverSrc.stepTableDefinitions.count, 1);
    assert.deepEqual(serverSrc.stepTableDefinitions.files, ['apps/server/src/legacy.ts']);
  });

  test('--strict fails on daemon endpoints and daemon step imports', () => {
    const cases = [
      ['apps/daemon/src/legacy.ts', "fetch('/api/machine/stop');\n"],
      ['apps/daemon/src/legacy.ts', "import { step } from './db/schema.js';\n"],
    ];

    for (const [path, body] of cases) {
      const root = fixture({ [path]: body });
      const result = json(root, ['--strict']);
      assert.equal(result.status, 1, path);
      assert.equal(result.body.strict.ok, false, path);
      assert.equal(result.body.strict.violations.length, 1, path);
    }
  });

  test('--strict fails on retired endpoints, step imports and legacy queries under integration', () => {
    const cases = [
      ['retired endpoints', "fetch('/api/machine/steer');\n"],
      ['step imports', "import { step } from '../../apps/server/src/db/schema.js';\n"],
      ['drizzle queries', 'const rows = db.select().from(step);\n'],
      ['raw SQL queries', 'const rows = sql`select * from step where id = ?`;\n'],
    ];

    for (const [label, body] of cases) {
      const root = fixture({ 'integration/flow.test.ts': body });
      const result = json(root, ['--strict']);
      assert.equal(result.status, 1, label);
      assert.equal(result.body.strict.ok, false, label);
      assert.equal(result.body.strict.violations.length, 1, label);
      assert.equal(result.body.strict.violations[0].area, 'integration', label);
    }
  });

  test('--strict fails on every eval detector', () => {
    const cases = [
      ['retiredEndpoints', "fetch('/api/machine/steer');\n"],
      ['legacyStepSymbols', "const quota = 'step_quota';\n"],
      ['stepTableImports', "import { step } from '../../apps/server/src/db/schema.js';\n"],
      ['stepTableQueries', 'const rows = db.select().from(step);\n'],
      ['stepTableDefinitions', "export const step = sqliteTable('step', { id: text('id') });\n"],
    ];

    for (const [detector, body] of cases) {
      const root = fixture({ 'eval/journey.ts': body });
      const result = json(root, ['--strict']);
      assert.equal(result.status, 1, detector);
      assert.equal(result.body.strict.ok, false, detector);
      assert.equal(result.body.strict.violations.length, 1, detector);
      assert.equal(result.body.strict.violations[0].area, 'eval', detector);
      assert.equal(result.body.strict.violations[0].detector, detector, detector);
    }
  });

  test('--json file lists are sorted and stable across runs', () => {
    const root = fixture({
      'apps/server/test/b.test.ts': "fetch('/api/machine/done/x');\n",
      'apps/server/test/a.test.ts': "fetch('/api/machine/done/y');\n",
    });

    const first = json(root).body;
    const second = json(root).body;
    assert.deepEqual(first, second);
    assert.deepEqual(area(first, 'apps/server/test').retiredEndpoints.files, [
      'apps/server/test/a.test.ts',
      'apps/server/test/b.test.ts',
    ]);
  });

  test('--strict fails on retired runtime dependencies including jsonpath-plus', () => {
    const cases = [
      ['apps/server/src/index.ts', 'apps/server/src', "import '@earendil-works/pi-durable';\n"],
      [
        'apps/server/src/jsonpath.ts',
        'apps/server/src',
        "import { JSONPath } from 'jsonpath-plus';\n",
      ],
      [
        'apps/server/test/jsonpath.test.ts',
        'apps/server/test',
        "const { JSONPath } = require('jsonpath-plus');\n",
      ],
      ['apps/server/test/smoke.test.ts', 'apps/server/test', "import { cpa } from '@cpajs/cpa';\n"],
      [
        'eval/suggest-replies/run.ts',
        'eval',
        "import { x } from '../../apps/server/src/coordinator/runtime/volatile.js';\n",
      ],
      ['apps/daemon/src/main.ts', 'apps/daemon/src', "import '@cpajs/cpa';\n"],
      ['integration/e2e.test.ts', 'integration', "import '@earendil-works/pi-durable';\n"],
      [
        'packages/oar-runtime/src/gate.ts',
        'packages/oar-runtime/src',
        "import { JSONPath } from 'jsonpath-plus';\n",
      ],
    ];

    for (const [path, areaName, body] of cases) {
      const root = fixture({ [path]: body });
      const result = json(root, ['--strict']);
      assert.equal(result.status, 1, path);
      assert.equal(result.body.strict.ok, false, path);
      assert.equal(result.body.strict.violations.length, 1, path);
      assert.equal(result.body.strict.violations[0].area, areaName, path);
      assert.equal(result.body.strict.violations[0].detector, 'retiredRuntimeDeps', path);
      assert.deepEqual(result.body.strict.violations[0].files, [path], path);
    }

    const longerNameRoot = fixture({
      'apps/server/src/jsonpath.ts': "import { JSONPath } from 'jsonpath-plus-extra';\n",
    });
    const longerNameResult = json(longerNameRoot, ['--strict']);
    assert.equal(longerNameResult.status, 0);
    assert.equal(longerNameResult.body.strict.ok, true);
  });

  test('--strict fails on retired coordinator table symbols across guarded areas and respects historical exclusions', () => {
    const violations = [
      ['apps/server/src/legacy.ts', 'apps/server/src', 'const x = coordinatorConversation;\n'],
      ['apps/server/src/legacy.ts', 'apps/server/src', 'const x = "coordinator_entry";\n'],
      ['apps/daemon/src/legacy.ts', 'apps/daemon/src', 'const x = coordinatorRun;\n'],
      ['integration/legacy.test.ts', 'integration', 'const x = "coordinator_run";\n'],
      ['eval/legacy.ts', 'eval', 'const x = "coordinator_lease";\n'],
    ];

    for (const [path, areaName, body] of violations) {
      const root = fixture({ [path]: body });
      const result = json(root, ['--strict']);
      assert.equal(result.status, 1, path);
      assert.equal(result.body.strict.ok, false, path);
      assert.equal(result.body.strict.violations[0].area, areaName, path);
      assert.equal(result.body.strict.violations[0].detector, 'legacyCoordinatorSymbols', path);
    }

    const cleanRoot = fixture({
      'apps/server/drizzle/0320_drop_coordinator.ts':
        "import '@earendil-works/pi-durable';\nconst t = 'coordinator_conversation';\n",
      'apps/server/src/db/schema-generation.ts': [
        "import { sqliteTable, text } from 'drizzle-orm/sqlite-core';",
        "export const coordinatorConversation = sqliteTable('coordinator_conversation', { id: text('id') });",
        "export const coordinatorEntry = sqliteTable('coordinator_entry', { id: text('id') });",
        "export const coordinatorRun = sqliteTable('coordinator_run', { id: text('id') });",
        "export const coordinatorLease = sqliteTable('coordinator_lease', { id: text('id') });",
      ].join('\n'),
      'apps/server/src/clean.ts': 'export const ok = true;\n',
    });

    const cleanResult = json(cleanRoot, ['--strict']);
    assert.equal(cleanResult.status, 0);
    assert.equal(cleanResult.body.strict.ok, true);
  });

  test('--strict fails when an AGENTS.md backticked repo path does not exist', () => {
    const root = fixture({
      'AGENTS.md': 'See `docs/missing.md`; `origin/main` is a git ref, not a path.\n',
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.equal(body.strict.ok, false);
    assert.deepEqual(body.pathIntegrity.violations, [
      {
        kind: 'agents-md-path',
        sourceFile: 'AGENTS.md',
        path: 'docs/missing.md',
      },
    ]);
  });

  test('--strict fails when exact merge-gate entries do not exist', () => {
    const root = fixture({
      'packages/shared/merge-gate-paths.json': mergeGatePaths({
        protected: ['docs/missing.md'],
        humanQueue: { credentials: ['scripts/missing.sh'] },
      }),
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.equal(body.strict.ok, false);
    assert.deepEqual(body.pathIntegrity.violations, [
      {
        kind: 'merge-gate-exact-path',
        sourceFile: 'packages/shared/merge-gate-paths.json',
        list: 'protected',
        path: 'docs/missing.md',
      },
      {
        kind: 'merge-gate-exact-path',
        sourceFile: 'packages/shared/merge-gate-paths.json',
        list: 'humanQueue.credentials',
        path: 'scripts/missing.sh',
      },
    ]);
  });

  test('--strict fails when autoMerge or mergeGateSource globs match no files', () => {
    const root = fixture({
      'packages/shared/merge-gate-paths.json': mergeGatePaths({
        autoMerge: ['docs/verify/**'],
        protected: ['defensive-but-unmatched/**'],
        mergeGateSource: ['missing-source/**'],
      }),
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.equal(body.strict.ok, false);
    assert.deepEqual(body.pathIntegrity.violations, [
      {
        kind: 'merge-gate-empty-glob',
        sourceFile: 'packages/shared/merge-gate-paths.json',
        list: 'autoMerge',
        path: 'docs/verify/**',
      },
      {
        kind: 'merge-gate-empty-glob',
        sourceFile: 'packages/shared/merge-gate-paths.json',
        list: 'mergeGateSource',
        path: 'missing-source/**',
      },
    ]);
  });

  test('merge-gate globs use tracked files when the root is a git repository', () => {
    const root = fixture({
      'docs/existing.md': '# Existing but initially untracked\n',
      'packages/shared/merge-gate-paths.json': mergeGatePaths({
        autoMerge: ['docs/**/*.md'],
      }),
    });
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', 'packages/shared/merge-gate-paths.json'], {
      cwd: root,
      stdio: 'ignore',
    });

    const untracked = json(root, ['--strict']);
    assert.equal(untracked.status, 1);
    assert.deepEqual(untracked.body.pathIntegrity.violations, [
      {
        kind: 'merge-gate-empty-glob',
        sourceFile: 'packages/shared/merge-gate-paths.json',
        list: 'autoMerge',
        path: 'docs/**/*.md',
      },
    ]);

    execFileSync('git', ['add', 'docs/existing.md'], { cwd: root, stdio: 'ignore' });
    const tracked = json(root, ['--strict']);
    assert.equal(tracked.status, 0);
    assert.equal(tracked.body.pathIntegrity.ok, true);
  });

  test('git path integrity ignores gitignored AGENTS.md files and basenames', () => {
    const root = fixture({
      '.gitignore': '.claude/\n',
      'AGENTS.md': 'See `orphan.ts` and `deleted-indexed.ts`.\n',
      '.claude/worktrees/sibling/AGENTS.md': 'See `docs/ignored-stale.md`.\n',
      '.claude/worktrees/sibling/orphan.ts': 'export const ignored = true;\n',
      'deleted-indexed.ts': 'export const deleted = true;\n',
    });
    execFileSync('git', ['init'], { cwd: root, stdio: 'ignore' });
    execFileSync('git', ['add', '.gitignore', 'AGENTS.md', 'deleted-indexed.ts'], {
      cwd: root,
      stdio: 'ignore',
    });
    rmSync(join(root, 'deleted-indexed.ts'));

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.deepEqual(body.pathIntegrity.violations, [
      {
        kind: 'agents-md-path',
        sourceFile: 'AGENTS.md',
        path: 'orphan.ts',
      },
      {
        kind: 'agents-md-path',
        sourceFile: 'AGENTS.md',
        path: 'deleted-indexed.ts',
      },
    ]);
  });

  test('the scan script itself is checked for missing docs citations', () => {
    const root = fixture({
      'scripts/gates/oar-zero-stale-scan.mjs': '// See docs/missing-scan-header.md for usage.\n',
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.deepEqual(body.pathIntegrity.violations, [
      {
        kind: 'scripts-stale-reference',
        sourceFile: 'scripts/gates/oar-zero-stale-scan.mjs',
        path: 'docs/missing-scan-header.md',
      },
    ]);
  });

  test('the scan script itself is exempt only from the retired route self-match', () => {
    const root = fixture({
      'scripts/gates/oar-zero-stale-scan.mjs': "const route = '/api/builds/:id/steps';\n",
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 0);
    assert.equal(body.pathIntegrity.ok, true);
    assert.equal(body.pathIntegrity.scanned.scriptFiles, 1);
  });

  test('--strict fails on retired build-steps routes and missing docs citations under scripts', () => {
    const root = fixture({
      'scripts/bad.mjs': [
        "const retired = '/api/builds/:id/steps';",
        '// See docs/missing.md for the migration notes.',
      ].join('\n'),
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    assert.equal(body.strict.ok, false);
    assert.deepEqual(body.pathIntegrity.violations, [
      {
        kind: 'scripts-stale-reference',
        sourceFile: 'scripts/bad.mjs',
        path: '/api/builds/:id/steps',
      },
      {
        kind: 'scripts-stale-reference',
        sourceFile: 'scripts/bad.mjs',
        path: 'docs/missing.md',
      },
    ]);

    const text = run(root, ['--strict']);
    assert.equal(text.status, 1);
    assert.match(
      text.stdout,
      /scripts-stale-reference: scripts\/bad\.mjs references docs\/missing\.md/,
    );
  });

  test('--strict passes a fixture whose referenced paths and glob targets exist', () => {
    const root = fixture({
      'AGENTS.md':
        'See `docs/existing.md` and `existing.ts`; `origin/main` is a git ref, not a path.\n',
      'apps/server/src/existing.ts': 'export {};\n',
      'docs/existing.md': '# Existing\n',
      'packages/shared/merge-gate-paths.json': mergeGatePaths({
        autoMerge: ['docs/**/*.md'],
        protected: ['**/.pi/**'],
        humanQueue: { scripts: ['scripts/existing.sh'] },
        mergeGateSource: ['docs/existing.md'],
      }),
      'scripts/existing.sh': '# See docs/existing.md\n',
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 0);
    assert.equal(body.strict.ok, true);
    assert.equal(body.pathIntegrity.ok, true);
    assert.deepEqual(body.pathIntegrity.violations, []);
  });

  test('backticked dotted code symbols in AGENTS.md are not flagged as missing paths', () => {
    const root = fixture({
      'AGENTS.md':
        'Use `MEASURE.conversation`, `TYPE.trace`, and `props.section` tokens; link `docs/existing.md`.\n',
      'docs/existing.md': '# Existing\n',
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 0);
    assert.equal(body.pathIntegrity.ok, true);
    assert.deepEqual(body.pathIntegrity.violations, []);
  });

  test('--strict fails when docs/architecture or site docs reference retired apps/server/src/services/', () => {
    const root = fixture({
      'docs/architecture/07-storage.md': 'See `apps/server/src/services/skills.ts`.\n',
      'site/src/content/docs/zh-cn/docs/architecture/07-storage.md':
        'See `apps/server/src/services/memory/cjk-fts5.ts`.\n',
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    const kinds = body.pathIntegrity.violations.map((v) => `${v.kind}:${v.sourceFile}`).sort();
    assert.deepEqual(kinds, [
      'retired-server-services-doc-path:docs/architecture/07-storage.md',
      'retired-server-services-doc-path:site/src/content/docs/zh-cn/docs/architecture/07-storage.md',
    ]);
  });

  test('--strict warns on oversized AGENTS.md and fails on retired skills and unreachable docs', () => {
    const root = fixture({
      'AGENTS.md': `${'x'.repeat(17000)}\n`,
      '.agents/skills/old-skill/SKILL.md': '# old-skill\n\n> **Retired.** Removed.\n',
      'docs/README.md': '# Docs\n',
      'docs/orphan.md': '# Orphan\n',
    });

    const { status, body } = json(root, ['--strict']);
    assert.equal(status, 1);
    const kinds = body.pathIntegrity.violations.map((v) => `${v.kind}:${v.sourceFile}`).sort();
    assert.deepEqual(kinds, [
      'docs-unreachable:docs/orphan.md',
      'retired-skill-in-autoload:.agents/skills/old-skill/SKILL.md',
    ]);
    const warningKinds = body.pathIntegrity.warnings.map((v) => `${v.kind}:${v.sourceFile}`).sort();
    assert.deepEqual(warningKinds, ['agents-md-budget:AGENTS.md']);
  });

  test('ignores git object ref:path specs in AGENTS.md while still catching missing paths', () => {
    const dir = fixture({
      'docs/ok.md': '# ok\n',
      'AGENTS.md': 'Read `origin/main:AGENTS.md`, `HEAD:docs/ok.md`, and `docs/missing.md`.\n',
    });
    const { body } = json(dir, ['--strict']);
    const paths = body.pathIntegrity.violations
      .filter((v) => v.kind === 'agents-md-path')
      .map((v) => v.path);
    assert.deepEqual(paths, ['docs/missing.md']);
  });

  test('--strict fails on retired terminology across guarded runtime areas', () => {
    const cases = [
      ['apps/server/src', 'apps/server/src/a.ts', 'export const k = "providers.summary";'],
      ['apps/daemon/src', 'apps/daemon/src/b.ts', 'import { x } from "./lightweight-model";'],
      ['integration', 'integration/c.ts', '/* lightweight\n * compaction model */'],
      ['eval', 'eval/d.ts', 'export const mode = "cutIn";'],
      [
        'packages/oar-runtime/src',
        'packages/oar-runtime/src/e.ts',
        'const s = "lightweight summarizer";',
      ],
    ];
    for (const [areaName, path, content] of cases) {
      const root = fixture({ [path]: content });
      const result = json(root, ['--strict']);
      assert.equal(result.status, 1, path);
      assert.equal(result.body.strict.ok, false, path);
      assert.equal(result.body.strict.violations.length, 1, path);
      assert.equal(result.body.strict.violations[0].area, areaName, path);
      assert.equal(result.body.strict.violations[0].detector, 'retiredTerminology', path);
      assert.deepEqual(result.body.strict.violations[0].files, [path], path);
    }
  });

  test('the repository itself passes strict path integrity', () => {
    const repositoryRoot = resolve(import.meta.dirname, '../..');
    const { status, body } = json(repositoryRoot, ['--strict']);
    assert.equal(body.pathIntegrity.ok, true);
    assert.equal(status, 0);
    assert.equal(body.strict.ok, true);
  });
});
