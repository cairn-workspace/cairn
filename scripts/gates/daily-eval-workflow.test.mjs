import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import yaml from 'yaml';

const ROOT = join(import.meta.dirname, '../..');
const WORKFLOW_PATH = join(ROOT, '.github/workflows/daily-eval.yml');

test('daily-eval workflow never swallows live smoke failures with continue-on-error', () => {
  const raw = readFileSync(WORKFLOW_PATH, 'utf8');
  const parsed = yaml.parse(raw);
  const steps = parsed?.jobs?.['daily-eval']?.steps ?? [];
  const smokeStep = steps.find((step) => step?.id === 'run-smoke');
  assert.ok(smokeStep, 'expected run-smoke step in daily-eval.yml');
  assert.notEqual(
    smokeStep['continue-on-error'],
    true,
    'run-smoke must not set continue-on-error: true (swallows passRate: 0 regressions)',
  );
  const memoryStep = steps.find((step) => step?.id === 'run-eval');
  assert.ok(memoryStep, 'expected run-eval step in daily-eval.yml');
  assert.notEqual(
    memoryStep['continue-on-error'],
    true,
    'run-eval must not set continue-on-error: true',
  );
});

test('daily-eval workflow updates pinned [eval-dashboard] scoreboard issue on every run', () => {
  const raw = readFileSync(WORKFLOW_PATH, 'utf8');
  const parsed = yaml.parse(raw);
  const steps = parsed?.jobs?.['daily-eval']?.steps ?? [];
  const dashboardStep = steps.find(
    (step) =>
      typeof step?.run === 'string' &&
      step.run.includes('[eval-dashboard] Daily Cairn Eval Scoreboard'),
  );
  assert.ok(
    dashboardStep,
    'expected a step updating the pinned [eval-dashboard] Daily Cairn Eval Scoreboard issue',
  );
  assert.equal(
    dashboardStep.if,
    'always()',
    'dashboard scoreboard update must run with if: always()',
  );
  assert.match(
    dashboardStep.run,
    /gh issue edit/,
    'dashboard step must update existing pinned issue',
  );
  assert.match(
    dashboardStep.run,
    /gh issue create/,
    'dashboard step must create pinned issue if absent',
  );
  assert.match(
    String(dashboardStep.env?.ARTIFACT_NAME ?? ''),
    /daily-eval-report-/,
    'dashboard step must reference HTML artifact name',
  );
});
