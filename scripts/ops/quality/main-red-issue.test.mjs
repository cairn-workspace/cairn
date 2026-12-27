import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { bodyOf, errorLines, planOf, standingOf } from './main-red-issue.mjs';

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

test('the error lines leave out timestamps, colours and command echoes', () => {
  const log = [
    '2026-12-27T04:56:00.1234567Z ##[group]Run fail-fast',
    '2026-12-27T04:56:01.1234567Z \u001b[31m[MISSING_EXPORT]\u001b[0m "Graphics" is not exported',
    '2026-12-27T04:56:02.1234567Z fine',
  ].join('\n');
  assert.deepEqual(errorLines(log), ['[MISSING_EXPORT] "Graphics" is not exported']);
});
