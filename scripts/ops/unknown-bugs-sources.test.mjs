import assert from 'node:assert/strict';
import test from 'node:test';
import { runSeededVerification } from './unknown-bugs-runner.mjs';
import {
  buildPairwiseAssumptionMatrix,
  ENVIRONMENTAL_ASSUMPTIONS,
  formatUnknownBugsSection,
  summarizeUnknownBugsSources,
  UNKNOWN_BUG_SOURCES,
} from './unknown-bugs-sources.mjs';

test('pairwise assumption matrix covers every pair of all 10 environmental assumptions', () => {
  const matrix = buildPairwiseAssumptionMatrix(ENVIRONMENTAL_ASSUMPTIONS);
  assert.equal(ENVIRONMENTAL_ASSUMPTIONS.length, 10);
  assert.ok(matrix.length > 0 && matrix.length <= 20, `compact matrix size: ${matrix.length}`);
  for (let i = 0; i < ENVIRONMENTAL_ASSUMPTIONS.length; i += 1) {
    for (let j = i + 1; j < ENVIRONMENTAL_ASSUMPTIONS.length; j += 1) {
      const a = ENVIRONMENTAL_ASSUMPTIONS[i];
      const b = ENVIRONMENTAL_ASSUMPTIONS[j];
      const covered = matrix.some(
        (tc) => tc.env[a.id] === a.values[1] && tc.env[b.id] === b.values[1],
      );
      assert.equal(covered, true, `missing pair (${a.id}, ${b.id})`);
    }
  }
});

test('all five unknown-bug sources catch a seeded bug of their kind', async () => {
  const seeded = await runSeededVerification(process.cwd());
  for (const src of UNKNOWN_BUG_SOURCES) {
    assert.equal(seeded[src]?.caught, true, `source ${src} failed to catch seeded bug`);
  }
});

test('summarizeUnknownBugsSources flags sources with zero bugs over 4 weeks for review', () => {
  const now = Date.parse('2026-12-13T15:00:00Z');
  const entries = [
    { at: '2026-11-20T00:00:00Z', source: 'class_sweep', bugsFound: 0 },
    { at: '2026-11-27T00:00:00Z', source: 'class_sweep', bugsFound: 0 },
    { at: '2026-12-04T00:00:00Z', source: 'class_sweep', bugsFound: 0 },
    { at: '2026-12-11T00:00:00Z', source: 'class_sweep', bugsFound: 0 },
    { at: '2026-12-12T00:00:00Z', source: 'log_intake', bugsFound: 3, seededCaught: 1 },
  ];
  const summary = summarizeUnknownBugsSources(entries, { nowMs: now });
  const sweepRow = summary.sources.find((s) => s.source === 'class_sweep');
  const logRow = summary.sources.find((s) => s.source === 'log_intake');
  assert.equal(sweepRow.reviewNeeded, true);
  assert.equal(logRow.bugsThisWeek, 3);
  assert.equal(logRow.reviewNeeded, false);
  const formatted = formatUnknownBugsSection(summary).join('\n');
  assert.match(formatted, /\[REVIEW: 0 bugs in 4w\]/);
  assert.match(formatted, /log_intake: 3\/wk/);
});
