import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { EXPERIMENTS } from '../../apps/nsh/src/lib/experiment-list.ts';
import { overdueExperiments } from './nsh-experiments-gate.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const DAY = 24 * 60 * 60 * 1000;

test('an experiment is overdue from the day after its end date', () => {
  const experiments = { talk: { issue: 1, ends: '2027-01-26' } };
  assert.deepEqual(overdueExperiments(experiments, Date.parse('2027-01-26T23:59:00Z')), []);
  assert.deepEqual(overdueExperiments(experiments, Date.parse('2027-01-27T00:00:00Z')), [
    { id: 'talk', issue: 1, ends: '2027-01-26' },
  ]);
});

test('every experiment names its issue and ends within 31 days of being changed', () => {
  const path = 'apps/nsh/src/lib/experiment-list.ts';
  const changed = execFileSync('git', ['log', '-1', '--format=%ct', '--', path], {
    cwd: ROOT,
    encoding: 'utf8',
  }).trim();
  const since = changed ? Number(changed) * 1000 : Date.now();
  for (const [id, { issue, ends }] of Object.entries(EXPERIMENTS)) {
    assert.ok(Number.isInteger(issue) && issue > 0, id);
    assert.match(ends, /^\d{4}-\d{2}-\d{2}$/, id);
    assert.ok(Date.parse(ends) <= since + 31 * DAY, `${id} ends too late`);
  }
});

test('every experiment switches something', () => {
  const src = join(ROOT, 'apps/nsh/src');
  const code = readdirSync(src, { recursive: true })
    .filter((path) => /\.tsx?$/.test(path))
    .map((path) => readFileSync(join(src, path), 'utf8'))
    .join('\n');
  for (const id of Object.keys(EXPERIMENTS)) assert.ok(code.includes(`experimentOn("${id}")`), id);
});

test('the nightly run checks the end dates', () => {
  const nightly = readFileSync(join(ROOT, '.github/workflows/nightly-hygiene.yml'), 'utf8');
  assert.match(nightly, /node scripts\/gates\/nsh-experiments-gate\.mjs/);
});
