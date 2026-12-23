import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  checkModuleScope,
  diffViolations,
  MIN_MODULES,
  partitionViolations,
  unresolvedResolutionBlindSpots,
  violationKeys,
} from './import-cycle-gate.mjs';

const GATE_SCRIPT = path.resolve(import.meta.dirname, 'import-cycle-gate.mjs');
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');

const BASE_DEPCRUISE_CONFIG = `module.exports = {
  forbidden: [{ name: 'no-circular', severity: 'error', from: {}, to: { circular: true } }],
  options: {
    doNotFollow: { path: 'node_modules|dist|\\\\.d\\\\.[cm]?ts$' },
    exclude: { path: '\\\\.d\\\\.[cm]?ts$' },
    tsPreCompilationDeps: true,
    parser: 'swc',
    enhancedResolveOptions: {
      extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'],
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
    },
  },
};
`;

function runGateCli(args, extraEnv = {}) {
  const env = { ...process.env };
  delete env.IMPORT_CYCLE_MIN_MODULES;
  Object.assign(env, extraEnv);
  return spawnSync(process.execPath, [GATE_SCRIPT, ...args], {
    encoding: 'utf8',
    env,
  });
}

test('violationKeys formats circular and non-circular violations deterministically', () => {
  const keys = violationKeys([
    {
      from: 'packages/b/index.ts',
      to: 'packages/a/index.ts',
      rule: { name: 'no-circular', severity: 'error' },
      cycle: [{ name: 'packages/a/index.ts' }, { name: 'packages/b/index.ts' }],
    },
    {
      from: 'apps/web/src/foo.test.ts',
      to: 'apps/server/src/bar.ts',
      rule: { name: 'no-cross-app-test-imports', severity: 'error' },
    },
    {
      from: 'packages/b/index.ts',
      to: 'packages/a/index.ts',
      rule: { name: 'no-circular', severity: 'error' },
      cycle: [{ name: 'packages/a/index.ts' }, { name: 'packages/b/index.ts' }],
    },
  ]);

  assert.deepEqual(keys, [
    '[no-cross-app-test-imports] apps/web/src/foo.test.ts → apps/server/src/bar.ts',
    'packages/b/index.ts → packages/a/index.ts → packages/b/index.ts',
  ]);
});

test('partitionViolations keeps non-circular error rules separate from circular baseline keys', () => {
  const partitioned = partitionViolations([
    {
      from: 'apps/a.ts',
      to: 'apps/b.ts',
      rule: { name: 'no-circular', severity: 'error' },
      cycle: [{ name: 'apps/b.ts' }, { name: 'apps/a.ts' }],
    },
    {
      from: 'apps/web/a.test.ts',
      to: 'apps/server/b.ts',
      rule: { name: 'no-cross-app-test-imports', severity: 'error' },
    },
  ]);

  assert.deepEqual(partitioned.circularKeys, ['apps/a.ts → apps/b.ts → apps/a.ts']);
  assert.deepEqual(partitioned.nonCircularErrors, [
    '[no-cross-app-test-imports] apps/web/a.test.ts → apps/server/b.ts',
  ]);
});

test('diffViolations identifies added and removed cycles', () => {
  const current = ['a.ts → b.ts → a.ts', 'c.ts → d.ts → c.ts'];
  const baseline = ['a.ts → b.ts → a.ts', 'old.ts → legacy.ts → old.ts'];

  assert.deepEqual(diffViolations(current, baseline), {
    added: ['c.ts → d.ts → c.ts'],
    removed: ['old.ts → legacy.ts → old.ts'],
  });
});

test('checkModuleScope fails with code 2 below MIN_MODULES and passes at or above threshold', () => {
  assert.equal(MIN_MODULES, 3000);
  const failed = checkModuleScope(638);
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 2);
  assert.match(failed.message, /only saw 638 modules \(expected >= 3000\)/);

  const passed = checkModuleScope(4171);
  assert.equal(passed.ok, true);
  assert.equal(passed.code, 0);
  assert.equal(passed.message, '[import-cycle-gate] cruised 4171 modules (min 3000)');
});

test('subprocess refuses clean report and refuses --update-baseline with exit 2 when module count < 3000', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'cairn-import-cycle-blind-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFileSync(path.join(tmpDir, '.dependency-cruiser.cjs'), BASE_DEPCRUISE_CONFIG, 'utf8');
  writeFileSync(
    path.join(tmpDir, 'a.mjs'),
    "import { b } from './b.mjs';\nexport const a = b + 1;\n",
    'utf8',
  );
  writeFileSync(path.join(tmpDir, 'b.mjs'), 'export const b = 1;\n', 'utf8');

  const tmpBaseline = path.join(tmpDir, 'baseline.json');

  const checkRun = runGateCli(['--root', tmpDir, '--baseline', tmpBaseline]);
  assert.equal(checkRun.status, 2, `Expected exit 2, stderr=${checkRun.stderr}`);
  assert.match(checkRun.stderr, /only saw \d+ modules \(expected >= 3000\)/);

  const updateRun = runGateCli(['--root', tmpDir, '--baseline', tmpBaseline, '--update-baseline']);
  assert.equal(updateRun.status, 2);
  assert.equal(existsSync(tmpBaseline), false);
});

test('subprocess detects new cycles (exit 1), updates baseline, and passes when baseline matches (exit 0)', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'cairn-import-cycle-detect-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFileSync(path.join(tmpDir, '.dependency-cruiser.cjs'), BASE_DEPCRUISE_CONFIG, 'utf8');
  writeFileSync(
    path.join(tmpDir, 'a.mjs'),
    "import { b } from './b.mjs';\nexport const a = () => b();\n",
    'utf8',
  );
  writeFileSync(
    path.join(tmpDir, 'b.mjs'),
    "import { a } from './a.mjs';\nexport const b = () => a;\n",
    'utf8',
  );

  const tmpBaseline = path.join(tmpDir, 'baseline.json');
  writeFileSync(tmpBaseline, JSON.stringify({ violations: [] }, null, 2), 'utf8');

  const failRun = runGateCli(['--root', tmpDir, '--baseline', tmpBaseline, '--min-modules', '2']);
  assert.equal(failRun.status, 1, `Expected exit 1, stderr=${failRun.stderr}`);
  assert.match(failRun.stdout, /\[import-cycle-gate\] cruised \d+ modules \(min 2\)/);
  assert.match(failRun.stderr, /new import cycle\(s\) introduced/);

  const updateRun = runGateCli([
    '--root',
    tmpDir,
    '--baseline',
    tmpBaseline,
    '--min-modules',
    '2',
    '--update-baseline',
  ]);
  assert.equal(updateRun.status, 0, `Expected exit 0, stderr=${updateRun.stderr}`);
  const savedBaseline = JSON.parse(readFileSync(tmpBaseline, 'utf8'));
  assert.ok(savedBaseline.violations.length >= 1);

  const passRun = runGateCli(['--root', tmpDir, '--baseline', tmpBaseline, '--min-modules', '2']);
  assert.equal(passRun.status, 0, `Expected exit 0, stderr=${passRun.stderr}`);
  assert.match(passRun.stdout, /\[import-cycle-gate\] ok: no new import cycles/);
});

test('subprocess resolves package exports well enough to detect a workspace cycle', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'cairn-workspace-cycle-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  mkdirSync(path.join(tmpDir, 'apps/daemon/src'), { recursive: true });
  mkdirSync(path.join(tmpDir, 'packages/shared/src'), { recursive: true });
  mkdirSync(path.join(tmpDir, 'node_modules/@cairn'), { recursive: true });
  symlinkSync(
    '../../packages/shared',
    path.join(tmpDir, 'node_modules/@cairn/shared'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  writeFileSync(
    path.join(tmpDir, 'packages/shared/package.json'),
    JSON.stringify(
      {
        name: '@cairn/shared',
        type: 'module',
        exports: { '.': './src/index.ts' },
      },
      null,
      2,
    ),
    'utf8',
  );
  writeFileSync(
    path.join(tmpDir, 'apps/daemon/src/feature.mjs'),
    "import { sharedValue } from '@cairn/shared';\nexport const featureValue = sharedValue;\n",
    'utf8',
  );
  writeFileSync(
    path.join(tmpDir, 'packages/shared/src/index.ts'),
    "import { featureValue } from '../../../apps/daemon/src/feature.mjs';\nexport const sharedValue = featureValue;\n",
    'utf8',
  );

  const tmpBaseline = path.join(tmpDir, 'baseline.json');
  writeFileSync(tmpBaseline, JSON.stringify({ violations: [] }, null, 2), 'utf8');
  const run = runGateCli(['--root', tmpDir, '--baseline', tmpBaseline, '--min-modules', '2']);
  assert.equal(run.status, 1, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stderr, /new import cycle\(s\) introduced/);
  assert.match(run.stderr, /apps\/daemon\/src\/feature\.mjs/);
});

test('subprocess resolves the production web alias well enough to detect an alias cycle', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'cairn-alias-cycle-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  copyFileSync(
    path.join(REPO_ROOT, '.dependency-cruiser.cjs'),
    path.join(tmpDir, '.dependency-cruiser.cjs'),
  );
  mkdirSync(path.join(tmpDir, 'apps/web/src/lib'), { recursive: true });
  writeFileSync(
    path.join(tmpDir, 'apps/web/src/feature.mjs'),
    "import { utilValue } from '@/lib/util.mjs';\nexport const featureValue = utilValue;\n",
    'utf8',
  );
  writeFileSync(
    path.join(tmpDir, 'apps/web/src/lib/util.mjs'),
    "import { featureValue } from '../feature.mjs';\nexport const utilValue = featureValue;\n",
    'utf8',
  );

  const tmpBaseline = path.join(tmpDir, 'baseline.json');
  writeFileSync(tmpBaseline, JSON.stringify({ violations: [] }, null, 2), 'utf8');
  const run = runGateCli(['--root', tmpDir, '--baseline', tmpBaseline, '--min-modules', '2']);
  assert.equal(run.status, 1, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stderr, /new import cycle\(s\) introduced/);
  assert.match(run.stderr, /apps\/web\/src\/feature\.mjs/);
});

test('subprocess fails closed when a local dependency cannot be resolved', (t) => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'cairn-unresolved-cycle-'));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  mkdirSync(path.join(tmpDir, 'apps'), { recursive: true });
  writeFileSync(
    path.join(tmpDir, 'apps/feature.mjs'),
    "import { missingValue } from './missing.mjs';\nexport const featureValue = missingValue;\n",
    'utf8',
  );

  const tmpBaseline = path.join(tmpDir, 'baseline.json');
  writeFileSync(tmpBaseline, JSON.stringify({ violations: [] }, null, 2), 'utf8');
  const run = runGateCli(['--root', tmpDir, '--baseline', tmpBaseline, '--min-modules', '1']);
  assert.equal(run.status, 2, `stdout=${run.stdout}\nstderr=${run.stderr}`);
  assert.match(run.stderr, /unresolved dependenc/);
  assert.match(run.stderr, /apps\/feature\.mjs/);
  assert.match(run.stderr, /\.\/missing\.mjs/);
});

test('subprocess fails immediately on non-circular error rules without hiding them in baseline', (t) => {
  const tmpDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cairn-non-circular-rule-')));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  writeFileSync(
    path.join(tmpDir, '.dependency-cruiser.cjs'),
    `module.exports = {
  forbidden: [
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    {
      name: 'no-cross-app-test-imports',
      severity: 'error',
      from: { path: '^apps/([^/]+)/test/' },
      to: { path: '^apps/', pathNot: '^apps/$1/' },
    },
  ],
  options: { parser: 'swc' },
};
`,
    'utf8',
  );
  mkdirSync(path.join(tmpDir, 'apps/server/test'), { recursive: true });
  mkdirSync(path.join(tmpDir, 'apps/daemon/src'), { recursive: true });
  writeFileSync(
    path.join(tmpDir, 'apps/server/test/bad.mjs'),
    "import { d } from '../../daemon/src/d.mjs';\nexport const x = d;\n",
    'utf8',
  );
  writeFileSync(path.join(tmpDir, 'apps/daemon/src/d.mjs'), 'export const d = 1;\n', 'utf8');

  const tmpBaseline = path.join(tmpDir, 'baseline.json');
  const run = runGateCli(['--root', tmpDir, '--baseline', tmpBaseline, '--min-modules', '2']);
  assert.equal(run.status, 1, `Expected exit 1, stderr=${run.stderr}`);
  assert.match(run.stderr, /forbidden import violation\(s\) detected/);
  assert.match(run.stderr, /\[no-cross-app-test-imports\]/);
});

test('repository import-cycle baseline stays at zero violations', () => {
  const baseline = JSON.parse(
    readFileSync(path.join(REPO_ROOT, 'scripts/gates/import-cycle-baseline.json'), 'utf8'),
  );
  assert.deepEqual(baseline.violations, []);
});

test('only the nsh app may import the modules its runtime provides', () => {
  const importing = (source, module) => ({
    source,
    dependencies: [{ module, couldNotResolve: true }],
  });
  assert.deepEqual(
    unresolvedResolutionBlindSpots({
      modules: [
        importing('apps/nsh/App.tsx', 'nsh/base'),
        importing('apps/nsh/src/lib/voice-input.ts', 'nsh-extra'),
        importing('apps/nsh/src/api/cairn-client.ts', 'websocket'),
        importing('apps/nsh/App.tsx', './src/missing'),
        importing('apps/web/src/main.tsx', 'nsh'),
      ],
    }),
    ['apps/nsh/App.tsx -> ./src/missing', 'apps/web/src/main.tsx -> nsh'],
  );
});
