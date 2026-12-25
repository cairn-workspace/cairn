import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { buildLocalVerifySteps } from '../../testing/verify-local.mjs';
import { formatAuditReport, percentile, summarizeRuns } from './ci-perf-audit.mjs';

test('percentile computes deterministic P50 and P95 on unsorted durations', () => {
  assert.equal(percentile([], 50), 0);
  assert.equal(percentile([100, 300, 200, 400, 500], 50), 300);
  assert.equal(percentile([100, 300, 200, 400, 500], 95), 500);
});

test('summarizeRuns separates pull_request and merge_group and flags P50 budget regressions', () => {
  const runs = [
    {
      event: 'pull_request',
      conclusion: 'success',
      createdAt: '2026-12-24T10:00:00Z',
      updatedAt: '2026-12-24T10:03:00Z',
    },
    {
      event: 'pull_request',
      conclusion: 'success',
      createdAt: '2026-12-24T11:00:00Z',
      updatedAt: '2026-12-24T11:03:20Z',
    },
    {
      event: 'merge_group',
      conclusion: 'success',
      createdAt: '2026-12-24T12:00:00Z',
      updatedAt: '2026-12-24T12:05:00Z',
    },
    {
      event: 'pull_request',
      conclusion: 'failure',
      createdAt: '2026-12-24T13:00:00Z',
      updatedAt: '2026-12-24T13:15:00Z',
    },
  ];
  const summary = summarizeRuns(runs, 240);
  assert.equal(summary.pull_request.count, 2);
  assert.equal(summary.pull_request.p50Sec, 180);
  assert.equal(summary.pull_request.regressed, false);
  assert.equal(summary.merge_group.count, 1);
  assert.equal(summary.merge_group.p50Sec, 300);
  assert.equal(summary.merge_group.regressed, true);
  assert.equal(summary.regressed, true);

  const report = formatAuditReport(summary, 240);
  assert.match(report, /pull_request/);
  assert.match(report, /merge_group/);
  assert.match(report, /REGRESSION/);
});

test('verify:local script is registered in package.json and plans core local checks', () => {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../../package.json'), 'utf8'));
  assert.equal(pkg.scripts['verify:local'], 'node scripts/testing/verify-local.mjs');
  const steps = buildLocalVerifySteps();
  const names = steps.map((s) => s.name);
  assert.ok(names.includes('lint'));
  assert.ok(names.includes('typecheck'));
  assert.ok(names.includes('test:changed'));
});
