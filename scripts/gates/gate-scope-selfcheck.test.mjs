import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  evaluateGateScope,
  GATE_CODE_AND_STYLE_EXTENSIONS,
  GATE_EXCLUDED_DIRS,
  GATE_JS_TS_EXT_RE,
  GATE_JS_TS_EXTENSIONS,
  GATE_SKIP_DIRS,
  isGateExcludedPath,
  resolveRepoGateMin,
} from '../lib/gate-scope.mjs';

const SCRIPTS_DIR = resolve(import.meta.dirname);
const REPO_ROOT = resolve(SCRIPTS_DIR, '../..');

function runGate(scriptName, { cwd = REPO_ROOT, args = [], env = {} } = {}) {
  return spawnSync(process.execPath, [join(SCRIPTS_DIR, scriptName), ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('evaluateGateScope fails with code 2 below threshold and passes at or above threshold', () => {
  const low = evaluateGateScope('demo-gate', 42, 100, 'files');
  assert.equal(low.ok, false);
  assert.equal(low.code, 2);
  assert.match(low.line, /\[demo-gate\] scanned 42 files \(min 100\)/);
  assert.match(low.error, /only saw 42 files \(expected >= 100\)/);

  const ok = evaluateGateScope('demo-gate', 100, 100, 'files');
  assert.equal(ok.ok, true);
  assert.equal(ok.code, 0);
  assert.equal(ok.error, null);
});

test('resolveRepoGateMin enforces repoMin in repoRoot, fixtureMin in temp dirs, and explicit env override everywhere', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cairn-gate-min-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  assert.equal(
    resolveRepoGateMin({
      targetDir: REPO_ROOT,
      repoRoot: REPO_ROOT,
      envVar: 'TEST_GATE_MIN',
      repoMin: 200,
      env: {},
    }),
    200,
  );
  assert.equal(
    resolveRepoGateMin({
      targetDir: tmp,
      repoRoot: REPO_ROOT,
      envVar: 'TEST_GATE_MIN',
      repoMin: 200,
      fixtureMin: 1,
      env: {},
    }),
    1,
  );
  assert.equal(
    resolveRepoGateMin({
      targetDir: tmp,
      repoRoot: REPO_ROOT,
      envVar: 'TEST_GATE_MIN',
      repoMin: 200,
      fixtureMin: 1,
      env: { TEST_GATE_MIN: '350' },
    }),
    350,
  );
});

test('resolveRepoGateMin treats a copied-scripts temp checkout without pnpm-workspace.yaml as a fixture', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cairn-gate-copied-scripts-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  assert.equal(
    resolveRepoGateMin({
      targetDir: tmp,
      repoRoot: tmp,
      envVar: 'TEST_GATE_MIN',
      repoMin: 500,
      fixtureMin: 1,
      env: {},
    }),
    1,
  );

  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), 'packages:\n  - apps/*\n', 'utf8');
  assert.equal(
    resolveRepoGateMin({
      targetDir: tmp,
      repoRoot: tmp,
      envVar: 'TEST_GATE_MIN',
      repoMin: 500,
      fixtureMin: 1,
      env: {},
    }),
    500,
  );
});

test('drizzle-drift-gate prints scanned count on real repo and exits 2 when scope shrinks below threshold', (t) => {
  const realRun = runGate('drizzle-drift-gate.mjs');
  assert.equal(realRun.status, 0, realRun.stderr);
  assert.match(realRun.stdout, /\[drizzle-drift-gate\] scanned \d+ drizzle migrations \(min 200\)/);

  const tmp = mkdtempSync(join(tmpdir(), 'cairn-drizzle-scope-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const shrunkRun = runGate('drizzle-drift-gate.mjs', {
    cwd: tmp,
    env: { DRIZZLE_DRIFT_MIN_MIGRATIONS: '200' },
  });
  assert.equal(shrunkRun.status, 2);
  assert.match(shrunkRun.stderr, /only saw 0 drizzle migrations \(expected >= 200\)/);
});

test('drizzle-drift-gate refuses a generator that could not read the schema and still exits 0', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cairn-drizzle-blind-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  const server = join(tmp, 'apps/server');
  mkdirSync(join(server, 'drizzle'), { recursive: true });
  writeFileSync(join(server, 'drizzle/0000_first.sql'), 'SELECT 1;\n');
  writeFileSync(join(tmp, 'package.json'), '{"name":"root","private":true}\n');
  writeFileSync(join(tmp, 'pnpm-workspace.yaml'), "packages: ['apps/*']\n");
  const answer = (line) =>
    writeFileSync(
      join(server, 'package.json'),
      JSON.stringify({ name: '@xiechimon/cairn', scripts: { 'db:generate': `echo "${line}"` } }),
    );
  const git = (...args) =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], {
      cwd: tmp,
    });
  git('init', '-q');
  git('add', '-A');
  git('commit', '-qm', 'first');
  const env = { DRIZZLE_DRIFT_MIN_MIGRATIONS: '1' };

  answer('Error [ERR_PACKAGE_PATH_NOT_EXPORTED]');
  const blind = runGate('drizzle-drift-gate.mjs', { cwd: tmp, env });
  assert.equal(blind.status, 1, blind.stdout);
  assert.match(blind.stdout, /ERR_PACKAGE_PATH_NOT_EXPORTED/);

  answer('No schema changes, nothing to migrate');
  const current = runGate('drizzle-drift-gate.mjs', { cwd: tmp, env });
  assert.equal(current.status, 0, current.stdout + current.stderr);
});

test('migration-main-gate exits 2 when journal entries fall below threshold', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cairn-migration-scope-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  mkdirSync(join(tmp, 'apps/server/drizzle/meta'), { recursive: true });
  writeFileSync(
    join(tmp, 'apps/server/drizzle/meta/_journal.json'),
    JSON.stringify({ entries: [{ idx: 0, tag: '0000_init', when: 1 }] }),
    'utf8',
  );

  const shrunkRun = runGate('migration-main-gate.mjs', {
    cwd: tmp,
    env: { MIGRATION_GATE_MIN_ENTRIES: '200' },
  });
  assert.equal(shrunkRun.status, 2);
  assert.match(shrunkRun.stderr, /only saw 1 journal entries \(expected >= 200\)/);
});

test('public-content-gate prints scanned file count and exits 2 when tracked files < threshold', (t) => {
  const tmp = mkdtempSync(join(tmpdir(), 'cairn-public-scope-'));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));
  execFileSync('git', ['init'], { cwd: tmp, stdio: 'ignore' });
  writeFileSync(join(tmp, 'a.txt'), 'hello\n', 'utf8');
  execFileSync('git', ['add', 'a.txt'], { cwd: tmp, stdio: 'ignore' });

  const shrunkRun = runGate('public-content-gate.mjs', {
    cwd: tmp,
    args: ['--staged'],
    env: { PUBLIC_CONTENT_MIN_FILES: '500' },
  });
  assert.equal(shrunkRun.status, 2);
  assert.match(shrunkRun.stdout, /\[public-content-gate\] scanned 1 tracked files \(min 500\)/);
  assert.match(shrunkRun.stderr, /only saw 1 tracked files \(expected >= 500\)/);

  const fixtureOk = runGate('public-content-gate.mjs', {
    cwd: tmp,
    args: ['--staged'],
  });
  assert.equal(fixtureOk.status, 0, fixtureOk.stderr);
  assert.match(fixtureOk.stdout, /\[public-content-gate\] scanned 1 tracked files \(min 1\)/);
});

test('spec-parse-gate exits 2 immediately when integration spec count falls below threshold', () => {
  const shrunkRun = runGate('spec-parse-gate.mjs', {
    env: { SPEC_PARSE_MIN_INTEGRATION_SPECS: '9999' },
  });
  assert.equal(shrunkRun.status, 2);
  assert.match(shrunkRun.stderr, /only saw \d+ integration test files \(expected >= 9999\)/);
});

test('historical CI replay of 5e61419dd..HEAD catches 2026-12-02 import-cycle blindness on day 0', () => {
  // Replay the recorded CI module-count timeline from the 2026-12-12 audit:
  // - 7d8eacf1d (2026-12-01): 4178 modules cruised -> healthy
  // - 5e61419dd (2026-12-02): TS7 parser drop -> 638 modules cruised (reported 0 cycles for 10 days!)
  // - HEAD under swc (2026-12-12): 4171 modules cruised -> healthy
  const timeline = [
    { sha: '7d8eacf1d', date: '2026-12-01', cruised: 4178, expectOk: true },
    { sha: '5e61419dd', date: '2026-12-02', cruised: 638, expectOk: false },
    { sha: 'ed3deb397', date: '2026-12-05', cruised: 638, expectOk: false },
    { sha: 'HEAD-swc', date: '2026-12-12', cruised: 4171, expectOk: true },
  ];

  let firstCaught = null;
  for (const point of timeline) {
    const res = evaluateGateScope('import-cycle-gate', point.cruised, 3000, 'modules');
    assert.equal(res.ok, point.expectOk, `Mismatch at ${point.sha}`);
    if (!res.ok && firstCaught === null) {
      firstCaught = point;
      assert.equal(res.code, 2);
    }
  }

  assert.deepEqual(firstCaught, {
    sha: '5e61419dd',
    date: '2026-12-02',
    cruised: 638,
    expectOk: false,
  });
});

test('shared gate-scope scan constants stay consistent across extensions and excluded dirs', () => {
  for (const ext of GATE_JS_TS_EXTENSIONS) {
    assert.equal(GATE_JS_TS_EXT_RE.test(`sample${ext}`), true, `expected ${ext} to match regex`);
    assert.equal(GATE_CODE_AND_STYLE_EXTENSIONS.has(ext), true);
  }
  assert.equal(GATE_CODE_AND_STYLE_EXTENSIONS.has('.css'), true);
  assert.equal(GATE_JS_TS_EXTENSIONS.has('.css'), false);
  for (const dir of GATE_EXCLUDED_DIRS) {
    assert.equal(GATE_SKIP_DIRS.has(dir), true, `expected ${dir} in GATE_SKIP_DIRS`);
  }
  assert.equal(isGateExcludedPath('apps/server/node_modules/pkg/index.ts'), true);
  assert.equal(isGateExcludedPath('apps\\server\\.claude\\notes.ts'), true);
  assert.equal(isGateExcludedPath('apps/server/src/index.ts'), false);
});

test('gate scripts consume shared scan constants from scripts/lib/gate-scope.mjs', () => {
  const unifiedGates = [
    'type-escape-ratchet.mjs',
    'test-habits-ratchet.mjs',
    'oar-boundary-gate.mjs',
    'oar-zero-stale-scan.mjs',
  ];
  for (const name of unifiedGates) {
    const content = readFileSync(join(SCRIPTS_DIR, name), 'utf8');
    assert.match(content, /from '\.\.[/]lib[/]gate-scope\.mjs'/, `${name} must import gate-scope`);
    assert.doesNotMatch(
      content,
      /^const (?:EXCLUDED_DIRS|SOURCE_EXTENSIONS)\s*=/m,
      `${name} must not redefine local EXCLUDED_DIRS/SOURCE_EXTENSIONS`,
    );
  }
});

test('every check in scripts/gates and scripts/testing is wired into .github/workflows/ci.yml', () => {
  const ciYml = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
  const ciReferencedScripts = [...ciYml.matchAll(/pnpm(?:\s+run)?\s+([a-zA-Z0-9:_-]+)/g)]
    .map((m) => pkg.scripts?.[m[1]])
    .filter(Boolean);
  const ciCorpus = [ciYml, ...ciReferencedScripts].join('\n');

  const helperLibs = new Set([
    'scripts/gates/api-route-ssot-ratchet.mjs',
    'scripts/gates/dune-slot-ast.mjs',
    'scripts/gates/generate-feature-map.mjs',
    'scripts/gates/issue-fields-gate.mjs',
    'scripts/gates/nsh-i18n-gate.mjs',
    'scripts/gates/pull-request-texts.mjs',
    'scripts/gates/ui-flicker-detector.mjs',
    'scripts/testing/beta-golden-journeys.mjs',
    'scripts/testing/clock-skew-preload.mjs',
    'scripts/testing/fake-stack-scripts.mjs',
    'scripts/testing/heavy-slots.mjs',
    'scripts/testing/nsh-feature-map.mjs',
    'scripts/testing/nsh-ui-walk.mjs',
    'scripts/testing/owned-process.mjs',
    'scripts/testing/red-on-parent.mjs',
    'scripts/testing/run-clock-skew.mjs',
    'scripts/testing/scrub-git-env.mjs',
    'scripts/testing/temp-env-run.mjs',
    'scripts/testing/test-admission.mjs',
    'scripts/testing/test-changed.mjs',
    'scripts/testing/test-network-guard.mjs',
    'scripts/testing/test-temp-run-fixture.mjs',
    'scripts/testing/test-tmpdir.mjs',
    'scripts/testing/timed-partition.mjs',
    'scripts/testing/verify-local.mjs',
  ]);

  const missing = [];
  for (const dir of ['scripts/gates', 'scripts/testing']) {
    for (const entry of readdirSync(join(REPO_ROOT, dir)).sort()) {
      if (!entry.endsWith('.mjs')) continue;
      const rel = `${dir}/${entry}`;
      if (helperLibs.has(rel)) continue;
      if (!ciCorpus.includes(rel)) {
        missing.push(rel);
      }
    }
  }
  assert.deepEqual(
    missing,
    [],
    'Every gate script and test in scripts/gates and scripts/testing must be run by .github/workflows/ci.yml',
  );
});
