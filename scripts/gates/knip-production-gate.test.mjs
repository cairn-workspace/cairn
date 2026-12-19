import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { test } from 'node:test';

const root = resolve(import.meta.dirname, '../..');

function readJson(path) {
  return JSON.parse(readFileSync(join(root, path), 'utf8'));
}

function runKnip() {
  const env = { ...process.env };
  delete env.CAIRN_HEAVY_GATE_BYPASS;
  const options = {
    cwd: root,
    encoding: 'utf8',
    env,
    maxBuffer: 10 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  };
  try {
    const stdout = execFileSync(
      'pnpm',
      ['exec', 'knip', '--production', '--include', 'files'],
      options,
    );
    return { status: 0, output: stdout };
  } catch (error) {
    return {
      status: error.status ?? 1,
      output: `${error.stdout ?? ''}${error.stderr ?? ''}`,
    };
  }
}

test('production dead-code and zero-stale gates are wired into scripts and verify-core', () => {
  // Production export ratcheting is out of scope for this slice.
  const packageJson = readJson('package.json');
  assert.match(packageJson.scripts['check:dead-code'], /(?:^|\s)--production(?:\s|$)/);

  const ci = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  const verifyCore = ci.split('  verify-core:')[1]?.split('\n  ops-tests:')[0] ?? '';
  assert.match(verifyCore, /pnpm check:dead-code/);
  assert.match(verifyCore, /pnpm check:oar-zero-stale/);

  const stepBlock = (name) =>
    verifyCore.split(`- name: ${name}`)[1]?.split('\n      - name:')[0] ?? '';
  const deadCodeStep = stepBlock('Dead production files (knip)');
  const zeroStaleStep = stepBlock('OAR zero-stale scan (strict)');
  assert.match(deadCodeStep, /if: needs\.changes\.outputs\.has-code != 'false'/);
  assert.match(zeroStaleStep, /run: pnpm check:oar-zero-stale/);
  assert.doesNotMatch(zeroStaleStep, /has-code/);
});

test('every knip ignoreIssues ratchet entry exists on disk', () => {
  const knip = readJson('knip.json');
  for (const path of Object.keys(knip.ignoreIssues)) {
    assert.equal(existsSync(join(root, path)), true, path);
  }
});

test('knip production mode catches a fresh unreferenced file and passes without it', () => {
  const orphanRelative = `apps/server/src/zz-knip-gate-orphan-${process.pid}.ts`;
  const orphan = join(root, orphanRelative);
  assert.equal(existsSync(orphan), false, `${orphanRelative} already exists`);

  writeFileSync(orphan, 'export const zzKnipGateOrphan = true;\n');
  try {
    const result = runKnip();
    assert.notEqual(result.status, 0, result.output);
    assert.ok(result.output.includes(orphanRelative), result.output);
  } finally {
    rmSync(orphan, { force: true });
  }

  const clean = runKnip();
  assert.equal(clean.status, 0, clean.output);
});

test('retired idle-memory and memory-flush files are absent from disk and knip ratchet', () => {
  const knip = readJson('knip.json');
  for (const retired of [
    'apps/server/src/coordinator/idle-memory.ts',
    'apps/server/src/coordinator/memory-flush.ts',
    'apps/server/src/services/step-queue.ts',
    'apps/server/src/services/step-lease.ts',
    'apps/server/src/services/step-route.ts',
    'apps/server/src/services/step-permission-wait.ts',
    'apps/server/src/services/step-groups/blocker-handoff.ts',
    'apps/server/src/services/step-groups/memory-trace.ts',
    'apps/server/src/services/step-groups/subscription.ts',
    'apps/server/src/services/build-step-complete.ts',
    'apps/server/src/services/build-step-failure.ts',
    'apps/server/src/services/build-step-park.ts',
    'apps/server/src/services/im-transcript-backfill.ts',
  ]) {
    assert.equal(existsSync(join(root, retired)), false, `${retired} should be deleted`);
    assert.equal(
      retired in knip.ignoreIssues,
      false,
      `${retired} should be removed from knip.json`,
    );
  }
});

test('s82: pruned daemon oar shims and dead shared modules are absent from disk and knip ratchet', () => {
  const knip = readJson('knip.json');
  for (const retired of [
    'apps/daemon/src/runtime/oar/adapter.ts',
    'apps/daemon/src/runtime/oar/lifecycle.ts',
    'apps/daemon/src/runtime/oar/stream-mapper.ts',
    'packages/shared/src/protocol/connect-relay.ts',
    'packages/shared/src/node/computer-skill-files.ts',
  ]) {
    assert.equal(existsSync(join(root, retired)), false, `${retired} should be deleted`);
    assert.equal(
      retired in knip.ignoreIssues,
      false,
      `${retired} should be removed from knip.json`,
    );
  }
});

function collectMisplacedTests(dir, results = []) {
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) collectMisplacedTests(full, results);
    else if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name)) results.push(full);
  }
  return results;
}

test('no test or spec files live under apps/*/src or packages/*/src', () => {
  const misplaced = [];
  for (const group of ['apps', 'packages']) {
    const groupDir = join(root, group);
    for (const pkg of readdirSync(groupDir, { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      for (const found of collectMisplacedTests(join(groupDir, pkg.name, 'src'))) {
        misplaced.push(found.slice(root.length + 1));
      }
    }
  }
  assert.deepEqual(misplaced, []);
});

test('scheme C wave 1 removes dead shims, stale biome rules, and consolidates infra roots', () => {
  const knip = readJson('knip.json');
  for (const removed of [
    'apps/daemon/src/runtime/acp/adapter.ts',
    'apps/daemon/src/runtime/acp/catalog.ts',
    'apps/daemon/src/runtime/acp/config.ts',
    'apps/daemon/src/runtime/acp/index.ts',
    'apps/daemon/src/runtime/acp/oar-client.ts',
    'apps/daemon/src/runtime/acp/process.ts',
    'apps/daemon/src/runtime/acp/translate.ts',
    'apps/server/src/lib/github-rest.ts',
    'apps/server/src/services/tool-images.ts',
    'apps/server/src/services/merge-announcement.ts',
    'apps/web/src/board/reply-delivery.ts',
    'apps/web/src/coordinator/chief-task-refs.test.ts',
    'scripts/fixtures/fixtures/fake-tray-helper.mjs',
  ]) {
    assert.equal(existsSync(join(root, removed)), false, `${removed} should be deleted`);
    assert.equal(
      removed in knip.ignoreIssues,
      false,
      `${removed} should be removed from knip.json`,
    );
  }

  const biome = readFileSync(join(root, 'biome.json'), 'utf8');
  assert.doesNotMatch(biome, /workers\/signal-relay/);

  for (const oldRoot of ['deploy', 'workers', 'apps/daemon/launchd']) {
    assert.equal(existsSync(join(root, oldRoot)), false, `${oldRoot} should be consolidated`);
  }
  for (const newRoot of ['infra/compose', 'infra/workers/feedback-relay', 'infra/launchd']) {
    assert.equal(existsSync(join(root, newRoot)), true, `${newRoot} should exist`);
  }
});

test('scheme C wave 2 consolidates infra, systemd, docker, and categorizes all scripts', () => {
  for (const oldPath of [
    'ops',
    'Dockerfile',
    'scripts/ops/systemd',
    'scripts/nightly-scan/systemd',
  ]) {
    assert.equal(existsSync(join(root, oldPath)), false, `${oldPath} should be moved`);
  }
  for (const newPath of [
    'infra/app-token-mint',
    'infra/docker/Dockerfile',
    'infra/docker/docker-entrypoint.sh',
    'infra/docker/litestream-config.mjs',
    'infra/systemd/cairn-app-token-mint.service',
    'infra/systemd/cairn-server.service',
    'infra/systemd/cairn-nightly-scan.service',
  ]) {
    assert.equal(existsSync(join(root, newPath)), true, `${newPath} should exist`);
  }
  const looseInScripts = readdirSync(join(root, 'scripts'), { withFileTypes: true }).filter((e) =>
    e.isFile(),
  );
  const looseInOps = readdirSync(join(root, 'scripts/ops'), { withFileTypes: true }).filter((e) =>
    e.isFile(),
  );
  assert.deepEqual(
    looseInScripts.map((e) => e.name),
    [],
  );
  assert.deepEqual(
    looseInOps.map((e) => e.name),
    [],
  );
  const compose = readFileSync(join(root, 'infra/compose/docker-compose.yml'), 'utf8');
  assert.match(compose, /dockerfile:\s*infra\/docker\/Dockerfile/);
});

test('scheme C wave 3 organizes server domains, routes, coordinator naming, and web boundaries', () => {
  const rootRoutes = readdirSync(join(root, 'apps/server/src')).filter(
    (name) => name.startsWith('routes') && name.endsWith('.ts'),
  );
  assert.deepEqual(rootRoutes, []);
  const routeFiles = readdirSync(join(root, 'apps/server/src/routes')).filter((name) =>
    name.endsWith('.ts'),
  );
  assert.ok(routeFiles.length >= 27, `expected >=27 route files, got ${routeFiles.length}`);

  const looseServices = readdirSync(join(root, 'apps/server/src/services')).filter((name) =>
    name.endsWith('.ts'),
  );
  assert.deepEqual(looseServices, []);

  for (const retired of [
    'apps/server/src/coordinator',
    'apps/server/src/services/chief',
    'apps/web/src/chief',
    'apps/web/src/fixtures',
    'apps/web/src/components/settings',
    'apps/web/src/design',
    'apps/web/src/board/design',
  ]) {
    assert.equal(existsSync(join(root, retired)), false, `${retired} should be removed`);
  }

  const fixtureFiles = readdirSync(join(root, 'apps/web/fixtures')).filter((name) =>
    name.endsWith('.ts'),
  );
  assert.ok(fixtureFiles.length >= 30, `expected >=30 fixture files, got ${fixtureFiles.length}`);
  assert.equal(existsSync(join(root, 'apps/web/design/gallery/main.tsx')), true);
  assert.equal(existsSync(join(root, 'apps/web/src/types/records.ts')), true);
  assert.equal(existsSync(join(root, 'apps/web/src/board/artifact/srcdoc.ts')), true);
});

test('scheme C wave 4 isolates shared node code, zeroes cycle baseline, unifies tla, and adds entrypoint', () => {
  for (const oldModelDir of [
    '.agents/skills/verify-merge-gate/model',
    '.agents/skills/verify-step-claim/model',
  ]) {
    assert.equal(existsSync(join(root, oldModelDir)), false, `${oldModelDir} should be moved`);
  }
  for (const suite of ['runtime', 'merge-gate', 'step-claim']) {
    const suiteDir = join(root, 'docs/tla', suite);
    assert.equal(existsSync(suiteDir), true, `${suiteDir} should exist`);
    const files = readdirSync(suiteDir);
    assert.ok(
      files.some((f) => f.endsWith('.tla')),
      `${suite} should contain .tla files`,
    );
    assert.ok(
      files.some((f) => f.endsWith('.cfg')),
      `${suite} should contain .cfg files`,
    );
  }
  const strayTla = execFileSync('git', ['ls-files', '-z', '*.tla', '*.cfg'], {
    cwd: root,
    encoding: 'utf8',
  })
    .split('\0')
    .filter((rel) => rel && !rel.startsWith('docs/tla/'));
  assert.deepEqual(strayTla, []);

  const baseline = readJson('scripts/gates/import-cycle-baseline.json');
  assert.deepEqual(baseline.violations, []);

  assert.equal(existsSync(join(root, 'packages/shared/src/node/index.ts')), true);
  const sharedRoot = readFileSync(join(root, 'packages/shared/src/index.ts'), 'utf8');
  assert.doesNotMatch(sharedRoot, /genai-conventions/);
  assert.doesNotMatch(sharedRoot, /from\s+['"]\.\/otel\.js['"]/);

  const packageJson = readJson('package.json');
  assert.equal(
    packageJson.scripts['check:import-cycles'],
    'node scripts/gates/import-cycle-gate.mjs',
  );
});
