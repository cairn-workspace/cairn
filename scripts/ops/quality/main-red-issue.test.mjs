import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import {
  bodyOf,
  errorLines,
  labelsOf,
  PRIORITIES,
  planOf,
  priorityOf,
  standingOf,
} from './main-red-issue.mjs';

const WORKFLOWS = fileURLToPath(new URL('../../../.github/workflows/', import.meta.url));

const run = (id, conclusion, event = 'push') => ({
  id,
  conclusion,
  event,
  head_sha: String(id).repeat(40).slice(0, 40),
  display_title: `change ${id}`,
  html_url: `https://example.test/${id}`,
  created_at: `2026-12-2${id}T00:00:00Z`,
});

test('every workflow that runs on main or on a schedule is watched', () => {
  const all = readdirSync(WORKFLOWS).map((file) =>
    parse(readFileSync(join(WORKFLOWS, file), 'utf8')),
  );
  const unattended = all
    .filter(({ on }) => on.schedule || on.push?.branches?.includes('main'))
    .map(({ name }) => name);
  const { workflows } = all.find(({ name }) => name === 'main-red').on.workflow_run;
  assert.ok(unattended.includes('site-deploy'));
  assert.deepEqual([...workflows].sort(), unattended.sort());
  assert.deepEqual(Object.keys(PRIORITIES).sort(), unattended.sort());
});

test('a red workflow names its first failure, its last good run and how often it failed', () => {
  const standing = standingOf([
    run(6, 'cancelled'),
    run(5, 'failure'),
    run(4, 'success', 'pull_request'),
    run(3, 'timed_out'),
    run(2, 'success'),
    run(1, 'failure'),
  ]);
  assert.equal(standing.state, 'red');
  assert.deepEqual(
    [standing.latest.id, standing.first.id, standing.lastGood.id, standing.failures],
    [5, 3, 2, 2],
  );
  const body = bodyOf('site-deploy', standing, [
    { name: 'deploy', steps: ['Build'], errors: ['error ``` here'] },
  ]);
  assert.match(body, /First failure: `3333333333` change 3/);
  assert.match(body, /Last good run: `2222222222`/);
  assert.match(body, /### deploy: Build/);
  assert.equal(body.match(/```/g).length, 2);
});

test('a newer good run makes it green, and cancelled runs alone say nothing', () => {
  assert.equal(standingOf([run(2, 'success'), run(1, 'failure')]).state, 'green');
  assert.equal(standingOf([run(1, 'cancelled'), run(2, 'skipped')]).state, 'unknown');
});

test('one issue is opened, kept, closed and opened again', () => {
  const [red, green] = [{ state: 'red' }, { state: 'green' }];
  assert.equal(planOf(red, undefined), 'create');
  assert.equal(planOf(red, { state: 'open' }), 'update');
  assert.equal(planOf(red, { state: 'closed' }), 'reopen');
  assert.equal(planOf(green, { state: 'open' }), 'close');
  assert.equal(planOf(green, { state: 'closed' }), 'none');
  assert.equal(planOf(green, undefined), 'none');
  assert.equal(planOf({ state: 'unknown' }, { state: 'open' }), 'none');
});

const at = (line) => `2026-12-27T04:56:00.1234567Z ${line}`;

test('the output of the failed step is shown, without timestamps, colours or other steps', () => {
  const log = [
    '##[group]Run node good.mjs',
    '##[endgroup]',
    '\u2139 fail 0',
    '##[group]Run node gate.mjs',
    'node gate.mjs',
    '##[endgroup]',
    '\u001b[31m16 new import cycle(s) introduced:\u001b[0m',
    '  + a.ts -> b.ts',
    '##[error]Process completed with exit code 1.',
    'Post job cleanup.',
  ].map(at);
  assert.deepEqual(errorLines(log.join('\n')), [
    '16 new import cycle(s) introduced:',
    '  + a.ts -> b.ts',
  ]);
});

test('a long output keeps its beginning and its end', () => {
  const output = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const log = ['##[endgroup]', ...output, '##[error]Process completed with exit code 1.'].map(at);
  const shown = errorLines(log.join('\n'));
  assert.equal(shown.length, 31);
  assert.deepEqual([shown[0], shown[15], shown.at(-1)], ['line 0', '\u2026', 'line 99']);
});

test('what users receive comes first, and a workflow red for three days moves up one level', () => {
  const first = { created_at: '2026-12-20T00:00:00Z' };
  const after = (days) => Date.parse(first.created_at) + days * 24 * 60 * 60 * 1000;
  assert.equal(priorityOf('site-deploy', first, after(0)), 'p0');
  assert.equal(priorityOf('OAR drift', first, after(2.9)), 'p2');
  assert.equal(priorityOf('OAR drift', first, after(3)), 'p1');
  assert.equal(priorityOf('site-deploy', first, after(30)), 'p0');
  assert.deepEqual(labelsOf('p1', ['p2', 'main-red', 'by:codex']).sort(), [
    'bug',
    'by:codex',
    'main-red',
    'p1',
    'ready-for-agent',
  ]);
});
