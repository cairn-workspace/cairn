import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateFeatureMap } from './feature-map-gate.mjs';
import {
  DEFAULT_FEATURE_MAP_REL_PATH,
  generateFeatureMap,
  writeFeatureMap,
} from './generate-feature-map.mjs';

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's167-feature-map-'));
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };
  write(
    'apps/web/src/App.tsx',
    `const PAGE_ROUTES = [{ path: '/app' }, { path: '/app/resources/providers' }, { path: '/tray' }];\n`,
  );
  write(
    'apps/web/src/chief/sample-panel.tsx',
    `export const Panel = () => <div data-testid="chief-panel" />;\n`,
  );
  write(
    'apps/server/src/routes-sample.ts',
    `app.get('/api/health', () => {});\napp.post('/api/teams/:teamId/tasks', () => {});\n`,
  );
  write(
    'apps/server/src/services/oar-coordinator-mcp.ts',
    `export const COORDINATOR_CORE_TOOL_NAMES = ['ask_user', 'dispatch_task'];\n`,
  );
  write(
    'apps/daemon/src/runtime/oar/helper-crew.ts',
    `export const tools = [{ name: 'spawn_helper' }];\n`,
  );
  write(
    'packages/shared/src/records/stream.ts',
    `export const harnessRuntimeSchema = z.enum(['pi', 'claude-code', 'codex']);\n`,
  );
  write(
    '.claude/skills/verify-cairn/packaged-journeys.json',
    JSON.stringify({ journeys: { 'j-core': { features: ['threads', 'providers'] } } }),
  );
  return dir;
}

test('generates a complete feature map from the real repo covering routes, tools, runtimes, and journeys', () => {
  const map = generateFeatureMap(process.cwd());
  assert.ok(map.stats.webRoutes > 0);
  assert.ok(map.stats.apiRoutes > 20);
  assert.ok(map.stats.coordinatorTools > 5);
  assert.ok(map.stats.runtimes > 5);
  const ids = new Set(map.features.map((f) => f.id));
  for (const required of [
    'threads',
    'coordinator-chat',
    'harness-dispatch',
    'providers',
    'machines',
  ]) {
    assert.ok(ids.has(required), `missing feature ${required}`);
  }
});

test('scans apps/web/e2e specs and maps verified e2e coverage without feature-map drift', () => {
  const map = generateFeatureMap(process.cwd());
  const byId = new Map(map.features.map((f) => [f.id, f]));
  for (const [fid, expectedSpec] of [
    ['token-usage', 'apps/web/e2e/usage-page.spec.ts'],
    ['machine-enrollment', 'apps/web/e2e/token-gate-enroll-poll.spec.ts'],
    ['mobile-web', 'apps/web/e2e/mobile-narrow.spec.ts'],
    ['push-notifications', 'apps/web/e2e/push-device-switch.spec.ts'],
    ['git-hosting', 'apps/web/e2e/project-new-github.spec.ts'],
    ['design-surface', 'apps/web/e2e/design-scale.spec.ts'],
    ['tailnet-login', 'apps/web/e2e/machine-tailnet-add.spec.ts'],
    ['research-loop', 'apps/web/e2e/made-deliverables.spec.ts'],
  ]) {
    const row = byId.get(fid);
    assert.ok(row, `missing feature ${fid}`);
    assert.ok(
      row.checks.e2e.includes(expectedSpec),
      `expected ${fid} checks.e2e to include ${expectedSpec}, got ${JSON.stringify(row.checks.e2e)}`,
    );
  }
  const strict = evaluateFeatureMap(process.cwd(), { strictCoverage: true });
  assert.equal(strict.ok, true, `strict coverage errors: ${JSON.stringify(strict.errors)}`);
  assert.deepEqual(strict.uncovered, []);
});

test('gate passes on freshly generated map and fails immediately on drift or unmapped route', () => {
  const dir = makeTempRepo();
  try {
    writeFeatureMap(dir);
    const pass = evaluateFeatureMap(dir);
    assert.equal(pass.ok, true);
    assert.deepEqual(pass.errors, []);

    fs.appendFileSync(
      path.join(dir, 'apps/server/src/routes-sample.ts'),
      `app.post('/api/unmapped-new-endpoint', () => {});\n`,
      'utf8',
    );
    const fail = evaluateFeatureMap(dir);
    assert.equal(fail.ok, false);
    assert.ok(fail.errors.some((e) => e.includes('drift')));
    assert.ok(fail.errors.some((e) => e.includes('POST /api/unmapped-new-endpoint')));

    fs.rmSync(path.join(dir, DEFAULT_FEATURE_MAP_REL_PATH));
    const missing = evaluateFeatureMap(dir);
    assert.equal(missing.ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
