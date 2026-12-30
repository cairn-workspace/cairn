import assert from 'node:assert/strict';
import test from 'node:test';
import { FEATURES } from '../../apps/nsh/feature-map/map.ts';
import {
  buildE2ePlan,
  E2E_RESULT_PREFIX,
  formatE2eMarkdown,
  generateE2eTestSource,
  parseE2eResultsFromOutput,
  summarizeE2eReport,
} from './nsh-feature-map.mjs';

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
