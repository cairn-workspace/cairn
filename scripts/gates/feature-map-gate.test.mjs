import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FEATURES } from '../../apps/nsh/feature-map/map.ts';
import {
  buildE2ePlan,
  E2E_RESULT_PREFIX,
  formatE2eMarkdown,
  generateE2eTestSource,
  parseE2eResultsFromOutput,
  summarizeE2eReport,
} from '../testing/nsh-feature-map.mjs';
import { evaluateFeatureMap } from './feature-map-gate.mjs';
import { generateFeatureMap, scanCoordinatorTools } from './generate-feature-map.mjs';

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 's167-feature-map-'));
  const write = (rel, content) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  };
  write(
    'apps/server/src/routes-sample.ts',
    `app.get('/api/health', () => {});\napp.post('/api/teams/:teamId/tasks', () => {});\n`,
  );
  write(
    'apps/server/src/services/coordinator/oar-coordinator-mcp.ts',
    `export const COORDINATOR_CORE_TOOL_NAMES = ['ask_user', 'dispatch_task'];\n`,
  );
  write(
    'apps/daemon/src/engine/oar/helper-crew.ts',
    `export const tools = [{ name: 'spawn_helper' }];\n`,
  );
  write(
    'packages/shared/src/protocol/stream.ts',
    `export const harnessRuntimeSchema = z.enum(['pi', 'claude-code', 'codex']);\n`,
  );
  return dir;
}

test('generates a complete feature map from the real repo covering routes, tools and runtimes', () => {
  const map = generateFeatureMap(process.cwd());
  assert.ok(map.stats.apiRoutes > 20);
  assert.ok(map.stats.coordinatorTools > 5);
  const coordToolNames = new Set(scanCoordinatorTools(process.cwd()).map((t) => t.name));
  assert.ok(
    coordToolNames.has('memory_search'),
    'missing memory_search from SSOT coordinatorTools',
  );
  assert.ok(coordToolNames.has('memory_write'), 'missing memory_write from SSOT coordinatorTools');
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

test('gate needs no committed map: a lane adding a test file passes with no map edit', () => {
  const dir = makeTempRepo();
  try {
    const mapErrors = (result) => result.errors.filter((e) => /feature map|drift/i.test(e));
    assert.deepEqual(mapErrors(evaluateFeatureMap(dir)), []);

    fs.mkdirSync(path.join(dir, 'apps/server/test'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'apps/server/test/brand-new.test.ts'),
      `import { test } from 'vitest';\ntest('x', async () => {});\n`,
      'utf8',
    );
    assert.deepEqual(mapErrors(evaluateFeatureMap(dir)), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('buildE2ePlan defaults to all features in both light and dark modes', () => {
  const plan = buildE2ePlan(['all'], FEATURES);
  assert.deepEqual(plan.schemes, ['light', 'dark']);
  assert.equal(plan.ids.length, FEATURES.length);
  assert.deepEqual(plan.unknown, []);
});

test('buildE2ePlan supports single theme flags, subset ids, and custom report path', () => {
  const lightPlan = buildE2ePlan(
    ['coordinator', 'settings-general', '--light', '--report', '/tmp/fm-report.json'],
    FEATURES,
  );
  assert.deepEqual(lightPlan.schemes, ['light']);
  assert.deepEqual(lightPlan.ids, ['coordinator', 'settings-general']);
  assert.equal(lightPlan.reportPath, '/tmp/fm-report.json');

  const darkPlan = buildE2ePlan(['coordinator', '--dark', '--target', 'windows'], FEATURES);
  assert.deepEqual(darkPlan.schemes, ['dark']);
  assert.equal(darkPlan.target, 'windows');
});

test('summarizeE2eReport maps every requested feature ID to pass/fail across themes and detects console errors', () => {
  const subset = FEATURES.slice(0, 3);
  const [f0, f1, f2] = subset;
  const rawResults = [
    {
      id: f0.id,
      colorScheme: 'light',
      status: 'pass',
      durationMs: 120,
      consoleErrors: [],
      error: null,
    },
    {
      id: f0.id,
      colorScheme: 'dark',
      status: 'pass',
      durationMs: 140,
      consoleErrors: [],
      error: null,
    },
    {
      id: f1.id,
      colorScheme: 'light',
      status: 'fail',
      durationMs: 210,
      consoleErrors: ['TypeError: dead button handler'],
      error: 'console error detected',
    },
    {
      id: f1.id,
      colorScheme: 'dark',
      status: 'pass',
      durationMs: 130,
      consoleErrors: [],
      error: null,
    },
    {
      id: f2.id,
      colorScheme: 'light',
      status: 'pass',
      durationMs: 110,
      consoleErrors: [],
      error: null,
    },
  ];

  const report = summarizeE2eReport(rawResults, subset, {
    schemes: ['light', 'dark'],
    target: 'macos',
  });

  assert.equal(report.ok, false);
  assert.equal(report.summary.totalFeatures, 3);
  assert.equal(report.summary.passedFeatures, 1);
  assert.equal(report.summary.failedFeatures, 2);
  assert.equal(report.summary.consoleErrorCount, 1);
  assert.equal(report.features[f0.id].status, 'pass');
  assert.equal(report.features[f1.id].status, 'fail');
  assert.equal(report.features[f2.id].status, 'fail');
  assert.match(report.features[f2.id].schemes.dark.error, /missing/i);

  const md = formatE2eMarkdown(report);
  assert.match(md, new RegExp(f0.id));
  assert.match(md, new RegExp(f1.id));
  assert.match(md, new RegExp(f2.id));
  assert.match(md, /PASS/);
  assert.match(md, /FAIL/);
});

test('generateE2eTestSource embeds auditFeature and parseE2eResultsFromOutput parses stdout lines', () => {
  const src = generateE2eTestSource({
    ids: ['coordinator', 'settings-general'],
    schemes: ['light', 'dark'],
    target: 'macos',
  });
  assert.match(src, /auditFeature/);
  assert.match(src, /"light","dark"/);
  assert.match(src, /"coordinator","settings-general"/);
  assert.match(src, new RegExp(E2E_RESULT_PREFIX));

  const parsed = parseE2eResultsFromOutput(
    `noise line\n${E2E_RESULT_PREFIX}{"id":"coordinator","colorScheme":"light","status":"pass","consoleErrors":[],"error":null}\n`,
  );
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'coordinator');
  assert.equal(parsed[0].status, 'pass');
});
