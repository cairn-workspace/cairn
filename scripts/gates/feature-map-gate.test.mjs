import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateFeatureMap } from './feature-map-gate.mjs';
import { generateFeatureMap } from './generate-feature-map.mjs';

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
    'apps/web/src/coordinator/sample-panel.tsx',
    `export const Panel = () => <div data-testid="chief-panel" />;\n`,
  );
  write(
    'apps/server/src/routes-sample.ts',
    `app.get('/api/health', () => {});\napp.post('/api/teams/:teamId/tasks', () => {});\n`,
  );
  write(
    'apps/server/src/services/coordinator/oar-coordinator-mcp.ts',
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

test('maps verified server test anchors without feature-map drift', () => {
  const map = generateFeatureMap(process.cwd());
  const byId = new Map(map.features.map((f) => [f.id, f]));
  for (const [fid, expectedTest] of [
    ['token-usage', 'apps/server/test/token-usage-cost.test.ts'],
    ['machine-enrollment', 'apps/server/test/machine-enrollment-requests.test.ts'],
    ['push-notifications', 'apps/server/test/push.test.ts'],
    ['git-hosting', 'apps/server/test/github-connection.test.ts'],
    ['design-surface', 'apps/server/test/oar-artifacts.test.ts'],
    ['tailnet-login', 'apps/server/test/cloudflare-access.test.ts'],
    ['research-loop', 'apps/server/test/agent-turn-kernel.test.ts'],
  ]) {
    const row = byId.get(fid);
    assert.ok(row, `missing feature ${fid}`);
    assert.ok(
      row.checks.unit.includes(expectedTest),
      `expected ${fid} checks.unit to include ${expectedTest}, got ${JSON.stringify(row.checks.unit)}`,
    );
  }
  const strict = evaluateFeatureMap(process.cwd());
  assert.equal(strict.ok, true, `strict coverage errors: ${JSON.stringify(strict.errors)}`);
  assert.deepEqual(strict.uncovered, []);
});

test('gate needs no committed map: a lane adding a spec file passes with no map edit', () => {
  const dir = makeTempRepo();
  try {
    const mapErrors = (result) => result.errors.filter((e) => /feature map|drift/i.test(e));
    assert.deepEqual(mapErrors(evaluateFeatureMap(dir)), []);

    fs.mkdirSync(path.join(dir, 'apps/web/e2e'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'apps/web/e2e/brand-new.spec.ts'),
      `import { test } from '@playwright/test';\ntest('x', async () => {});\n`,
      'utf8',
    );
    assert.deepEqual(mapErrors(evaluateFeatureMap(dir)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
