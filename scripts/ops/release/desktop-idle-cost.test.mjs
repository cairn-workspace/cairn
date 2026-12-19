import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluate, measureBestOf, parseSummary } from './desktop-idle-cost.mjs';

const budgets = {
  cpuMedianPercent: { settled: 3, waiting: 10, streaming: 15 },
  memory: { totalMaxMb: 900, growthMaxMb: 120 },
};
const ok = {
  state: 'waiting',
  windowOnScreen: true,
  cpuMedian: 7.4,
  rssLastMb: 470,
  rssGrowthMb: 10,
};

test('a run inside every ceiling reports nothing', () => {
  assert.deepEqual(evaluate([ok], budgets), []);
});

test('the stepped-sprite regression (26 % of a core while waiting) is a breach', () => {
  const breaches = evaluate([{ ...ok, cpuMedian: 26.1 }], budgets);
  assert.equal(breaches.length, 1);
  assert.match(breaches[0], /waiting: CPU median 26.1%/);
});

test('memory that keeps growing over the hour is a breach', () => {
  const hour = { ...ok, state: 'streaming', label: 'streaming-1h', cpuMedian: 5, rssGrowthMb: 200 };
  assert.match(evaluate([hour], budgets)[0], /grew 200 MB in an hour/);
});

test('a run that could not measure, or ran with the window hidden, is never silent', () => {
  assert.match(
    evaluate([{ state: 'settled', error: 'the shell did not start' }], budgets)[0],
    /could not measure/,
  );
  assert.match(evaluate([{ ...ok, windowOnScreen: false }], budgets)[0], /not on screen/);
});

test('mini output without a summary line is an error, not a pass', () => {
  assert.equal(parseSummary('', 'waiting').error, 'the mini returned no summary');
  assert.equal(parseSummary('{"summary":"waiting","cpuMedian":2}\n', 'waiting').cpuMedian, 2);
});

test('host noise has to lose three times: a slow first run is measured again, a real regression loses every time', () => {
  const step = { state: 'waiting', seconds: 180, interval: 5 };
  const noisy = [
    { ...ok, cpuMedian: 21 },
    { ...ok, cpuMedian: 3.4 },
  ];
  assert.equal(measureBestOf(step, 'dist', budgets, () => noisy.shift()).cpuMedian, 3.4);
  let runs = 0;
  const regressed = measureBestOf(step, 'dist', budgets, () => {
    runs += 1;
    return { ...ok, cpuMedian: 26 };
  });
  assert.equal(runs, 3);
  assert.equal(evaluate([regressed], budgets).length, 1);
});

test('the state file shows a state that only passed on its third attempt, with every attempt measured', () => {
  const step = { state: 'waiting', seconds: 180, interval: 5 };
  const medians = [21, 14, 3.4];
  const result = measureBestOf(step, 'dist', budgets, () => ({
    ...ok,
    cpuMedian: medians.shift(),
  }));
  assert.equal(result.passedOnAttempt, 3);
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.cpuMedian),
    [21, 14, 3.4],
  );
  const failed = measureBestOf(step, 'dist', budgets, () => ({ ...ok, cpuMedian: 26 }));
  assert.equal(failed.passedOnAttempt, null);
  assert.equal(failed.attempts.length, 3);
});
