import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import {
  BOUNDARY_TARGETS,
  extractCiJobBlock,
  runUpdateInstallBoundaryGate,
  scanCiWiring,
  scanLocalHostSource,
  scanUpdaterSource,
} from './update-install-boundary-gate.mjs';

const GATE_PATH = resolve(import.meta.dirname, 'update-install-boundary-gate.mjs');
const REPO_ROOT = resolve(import.meta.dirname, '../..');
const LOCAL_HOST_REL = 'apps/nsh/native/src/local_host.rs';
const APP_UPDATE_REL = 'apps/nsh/src/lib/app-update.ts';
const UI_STATE_REL = 'apps/nsh/src/store/app-store/ui-state.ts';
const CI_REL = '.github/workflows/ci.yml';

const CLEAN_LOCAL_HOST = readFileSync(join(REPO_ROOT, LOCAL_HOST_REL), 'utf8');
const CLEAN_APP_UPDATE = readFileSync(join(REPO_ROOT, APP_UPDATE_REL), 'utf8');
const CLEAN_UI_STATE = readFileSync(join(REPO_ROOT, UI_STATE_REL), 'utf8');
const CLEAN_CI = readFileSync(join(REPO_ROOT, CI_REL), 'utf8');

function makeFixture(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'update-boundary-gate-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const files = {
    [LOCAL_HOST_REL]: CLEAN_LOCAL_HOST,
    [APP_UPDATE_REL]: CLEAN_APP_UPDATE,
    [UI_STATE_REL]: CLEAN_UI_STATE,
    [CI_REL]: CLEAN_CI,
    ...overrides,
  };
  for (const [rel, content] of Object.entries(files)) {
    if (content === null) continue;
    const abs = join(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

test('gate passes on the repository with all four boundary targets and repo scope floor', () => {
  assert.equal(BOUNDARY_TARGETS.length, 4);
  const result = runUpdateInstallBoundaryGate(REPO_ROOT);
  assert.deepEqual(result.violations, []);
  assert.equal(result.checkedFiles, 4);
  assert.equal(result.minCount, 4);
  assert.equal(result.code, 0);
  assert.equal(result.ok, true);
});

test('red on parent: Windows runtime_folder falling back to bundled fails R1', (t) => {
  const parentFallback = CLEAN_LOCAL_HOST.replace(
    /let root = resolve_app_data_dir\(\)[\s\S]*?pick_windows_runtime_dir\([\s\S]*?\n {4}\)/,
    'let Some(root) = resolve_app_data_dir().map(|dir| local_host_runtime::runtime_root_dir(&dir)) else { return Some(bundled); };\n    Some(local_host_runtime::prepare_windows_runtime_dir(&bundled, &root, &version).unwrap_or(bundled))',
  );
  assert.notEqual(
    parentFallback,
    CLEAN_LOCAL_HOST,
    'fixture replacement must actually alter the source',
  );
  const violations = scanLocalHostSource(LOCAL_HOST_REL, parentFallback);
  assert.ok(violations.some((v) => v.rule === 'rust-runtime-fail-closed'));
  const dir = makeFixture(t, { [LOCAL_HOST_REL]: parentFallback });
  assert.equal(runUpdateInstallBoundaryGate(dir).code, 1);
});

test('pick_windows_runtime_dir returning bundled_dir or unwrap_or on prepare fails R1', () => {
  const returningBundled = CLEAN_LOCAL_HOST.replace(
    'if dir.starts_with(install_root) { None } else { Some(dir) }',
    'Some(bundled_dir.to_path_buf())',
  );
  assert.ok(
    scanLocalHostSource(LOCAL_HOST_REL, returningBundled).some(
      (v) => v.rule === 'rust-runtime-fail-closed',
    ),
  );
  const unwrapPrepare = CLEAN_LOCAL_HOST.replace(
    'let dir = prepare(bundled_dir, root, version).ok()?;',
    'let dir = prepare(bundled_dir, root, version).unwrap();',
  );
  assert.ok(
    scanLocalHostSource(LOCAL_HOST_REL, unwrapPrepare).some(
      (v) => v.rule === 'rust-runtime-fail-closed',
    ),
  );
});

test('override pointing inside install_root without starts_with(install_root) check fails R1', () => {
  const unsafeOverride = CLEAN_LOCAL_HOST.replace(
    'return if override_dir.starts_with(&install_root) { None } else { Some(override_dir) };',
    'return Some(override_dir);',
  );
  assert.notEqual(unsafeOverride, CLEAN_LOCAL_HOST);
  assert.ok(
    scanLocalHostSource(LOCAL_HOST_REL, unsafeOverride).some(
      (v) => v.rule === 'rust-runtime-fail-closed',
    ),
  );
});

test('launch() bypassing runtime_folder() with folder() fails R2', () => {
  const bypassLaunch = CLEAN_LOCAL_HOST.replace(
    'let dir = runtime_folder().ok_or("local server runtime outside the install directory is unavailable")?;',
    'let dir = folder().ok_or("this build carries no local server")?;',
  );
  assert.notEqual(bypassLaunch, CLEAN_LOCAL_HOST);
  assert.ok(
    scanLocalHostSource(LOCAL_HOST_REL, bypassLaunch).some(
      (v) => v.rule === 'rust-launch-and-reattach-boundary',
    ),
  );
});

test('start() reattaching with unverified nullable runtime_folder dir fails R2', () => {
  const unsafeReattach = CLEAN_LOCAL_HOST.replace(
    'if let (Some(app_data_dir), Some(dir)) = (resolve_app_data_dir(), runtime_folder()) {',
    'if let Some(app_data_dir) = resolve_app_data_dir() { let dir = runtime_folder();',
  );
  assert.notEqual(unsafeReattach, CLEAN_LOCAL_HOST);
  assert.ok(
    scanLocalHostSource(LOCAL_HOST_REL, unsafeReattach).some(
      (v) => v.rule === 'rust-launch-and-reattach-boundary',
    ),
  );
});

test('updater TS force-kill or manual install-dir rename/delete fails R3, comments do not false-positive', () => {
  const forceKill = scanUpdaterSource(
    UI_STATE_REL,
    `${CLEAN_UI_STATE}\nconst x = "taskkill /F /PID 1234";\n`,
  );
  assert.ok(forceKill.some((v) => v.rule === 'ts-updater-no-force-kill-or-manual-swap'));

  const sigkill = scanUpdaterSource(APP_UPDATE_REL, `${CLEAN_APP_UPDATE}\nproc.kill("SIGKILL");\n`);
  assert.ok(sigkill.some((v) => v.rule === 'ts-updater-no-force-kill-or-manual-swap'));

  const rename = scanUpdaterSource(
    APP_UPDATE_REL,
    `${CLEAN_APP_UPDATE}\nrenameSync("/a", "/b");\n`,
  );
  assert.ok(rename.some((v) => v.rule === 'ts-updater-no-force-kill-or-manual-swap'));

  const commented = scanUpdaterSource(
    APP_UPDATE_REL,
    `${CLEAN_APP_UPDATE}\n// Never call taskkill or SIGKILL or renameSync here (https://example.test/reason).\n`,
  );
  assert.deepEqual(commented, []);
});

test('R4 catches missing CI wiring, missing unit-test run, and has-code skip condition', () => {
  const withoutTest = CLEAN_CI.replace(
    'node --test scripts/gates/update-install-boundary-gate.test.mjs\n',
    '',
  );
  assert.notEqual(withoutTest, CLEAN_CI);
  assert.ok(scanCiWiring(withoutTest).some((v) => v.rule === 'ci-wiring-in-verify-core'));

  const withHasCode = CLEAN_CI.replace(
    '      - name: Update install directory boundary gate\n',
    "      - name: Update install directory boundary gate\n        if: needs.changes.outputs.has-code != 'false'\n",
  );
  assert.notEqual(withHasCode, CLEAN_CI);
  assert.ok(scanCiWiring(withHasCode).some((v) => v.rule === 'ci-wiring-in-verify-core'));

  const commentedGate = CLEAN_CI.replace(
    '          node scripts/gates/update-install-boundary-gate.mjs',
    '          # node scripts/gates/update-install-boundary-gate.mjs',
  );
  assert.ok(scanCiWiring(commentedGate).some((v) => v.rule === 'ci-wiring-in-verify-core'));

  const verifyCore = extractCiJobBlock(CLEAN_CI, 'verify-core');
  assert.ok(verifyCore.includes('scripts/gates/update-install-boundary-gate.mjs'));
});

test('scope self-check refuses to pass an empty directory (exit code 2) and partial copies report missing targets', (t) => {
  const trulyEmpty = mkdtempSync(join(tmpdir(), 'update-boundary-empty-'));
  t.after(() => rmSync(trulyEmpty, { recursive: true, force: true }));
  const emptyResult = runUpdateInstallBoundaryGate(trulyEmpty);
  assert.equal(emptyResult.code, 2);
  assert.equal(emptyResult.ok, false);
  assert.match(
    emptyResult.scope.line,
    /\[update-install-boundary-gate\] scanned 0 files \(min 1\)/,
  );

  const partial = makeFixture(t, { [CI_REL]: null, [UI_STATE_REL]: null });
  const partialResult = runUpdateInstallBoundaryGate(partial);
  assert.equal(partialResult.checkedFiles, 2);
  assert.ok(partialResult.violations.some((v) => v.rule === 'missing-boundary-target'));
  assert.equal(partialResult.ok, false);
});

test('repo scope floor repoMin=4 rejects a partial repo tree with code 2', (t) => {
  const partialRepo = makeFixture(t, { [CI_REL]: null, [UI_STATE_REL]: null });
  writeFileSync(join(partialRepo, 'pnpm-workspace.yaml'), 'packages: []\n', 'utf8');
  const result = runUpdateInstallBoundaryGate(partialRepo, { repoRoot: partialRepo });
  assert.equal(result.minCount, 4);
  assert.equal(result.code, 2);
  assert.equal(result.ok, false);

  const cli = spawnSync(process.execPath, [GATE_PATH, '--root', partialRepo], { encoding: 'utf8' });
  assert.notEqual(cli.status, 0);

  const badFlag = spawnSync(process.execPath, [GATE_PATH, '--unknown-flag'], { encoding: 'utf8' });
  assert.equal(badFlag.status, 2);
});

test('windows versioned release layout tests pass under verify-core', () => {
  const testFile = join(REPO_ROOT, 'scripts/release/prepare-windows-versioned-layout.test.mjs');
  const run = spawnSync(process.execPath, ['--test', testFile], { encoding: 'utf8' });
  assert.equal(
    run.status,
    0,
    `prepare-windows-versioned-layout.test.mjs failed:\n${run.stdout}\n${run.stderr}`,
  );
});
