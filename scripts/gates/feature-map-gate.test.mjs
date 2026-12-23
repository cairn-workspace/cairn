import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { evaluateFeatureMap } from './feature-map-gate.mjs';
import { generateFeatureMap, VERIFIED_FEATURE_TEST_ANCHORS } from './generate-feature-map.mjs';

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's167-feature-map-'));
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };
  write(
    'apps/nsh/src/components/ChiefPanel.tsx',
    `export const Panel = () => <view testID="chief-panel" />;\n`,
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
  return dir;
}

test('generates a complete feature map from the real repo covering routes, tools and runtimes', () => {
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

test('native client tests and named test anchors cover every feature', () => {
  const map = generateFeatureMap(process.cwd());
  const byId = new Map(map.features.map((f) => [f.id, f]));
  assert.ok(byId.get('machine-enrollment').checks.e2e.includes('apps/nsh/Auth.test.tsx'));
  assert.ok(byId.get('token-usage').checks.anchored.includes('apps/nsh/App.test.tsx'));
  const strict = evaluateFeatureMap(process.cwd());
  assert.equal(strict.ok, true, `strict coverage errors: ${JSON.stringify(strict.errors)}`);
  assert.deepEqual(strict.uncovered, []);
});

test('every named test anchor exists', () => {
  const missing = Object.values(VERIFIED_FEATURE_TEST_ANCHORS)
    .flat()
    .filter((rel) => !fs.existsSync(path.join(process.cwd(), rel)));
  assert.deepEqual(missing, []);
});

test('gate needs no committed map: a lane adding a test file passes with no map edit', () => {
  const dir = makeTempRepo();
  try {
    const mapErrors = (result) => result.errors.filter((e) => /feature map|drift/i.test(e));
    assert.deepEqual(mapErrors(evaluateFeatureMap(dir)), []);

    fs.mkdirSync(path.join(dir, 'apps/nsh'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'apps/nsh/BrandNew.test.tsx'),
      `import { test } from 'nsh/test';\ntest('x', async () => {});\n`,
      'utf8',
    );
    assert.deepEqual(mapErrors(evaluateFeatureMap(dir)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
