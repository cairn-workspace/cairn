import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const WORKFLOWS = join(import.meta.dirname, '../..', '.github/workflows');

function concurrencyOf(name) {
  const text = readFileSync(join(WORKFLOWS, `${name}.yml`), 'utf8');
  const block = /^concurrency:\n {2}group: (.+)\n {2}cancel-in-progress: (.+)\n/m.exec(text);
  assert.ok(block, `${name}.yml needs a top-level concurrency block`);
  return { group: block[1], cancel: block[2] };
}

function evaluate(text, context) {
  const format = (template, ...values) => template.replace(/\{(\d+)\}/g, (_, i) => values[i]);
  const startsWith = (value, prefix) => String(value).startsWith(prefix);
  const run = (expression) =>
    new Function('github', 'format', 'startsWith', `return (${expression});`)(
      context,
      format,
      startsWith,
    );
  const whole = /^\$\{\{\s*([\s\S]*?)\s*\}\}$/.exec(text);
  if (whole) return run(whole[1]);
  if (!text.includes('${{')) {
    try {
      return run(text);
    } catch {
      return text;
    }
  }
  return text.replace(/\$\{\{\s*([\s\S]*?)\s*\}\}/g, (_, expression) => run(expression));
}

const pull = (number, action = 'synchronize') => ({
  event_name: 'pull_request',
  ref: `refs/pull/${number}/merge`,
  event: { action, pull_request: { number } },
});

function decision(name, context) {
  const { group, cancel } = concurrencyOf(name);
  return { group: evaluate(group, context), cancel: evaluate(cancel, context) === true };
}

test('ci runs one group per pull request and cancels a superseded head', () => {
  const first = decision('ci', pull(7));
  assert.equal(first.group, 'ci-pr-7');
  assert.equal(first.cancel, true);
  assert.notEqual(first.group, decision('ci', pull(8)).group);
  assert.equal(decision('ci', pull(7, 'opened')).group, first.group);
});

const queue = (ref) => ({ event_name: 'merge_group', ref, event: {} });

test('each merge-queue candidate gets its own ci group and none is cancelled', () => {
  const first = decision('ci', queue('refs/heads/gh-readonly-queue/main/pr-1-aaa'));
  const second = decision('ci', queue('refs/heads/gh-readonly-queue/main/pr-2-bbb'));
  assert.notEqual(first.group, second.group);
  assert.equal(first.cancel, false);
  assert.equal(second.cancel, false);
});

test('a pull request never shares a group with a merge-queue candidate', () => {
  const pr = decision('ci', pull(2900));
  assert.notEqual(
    pr.group,
    decision('ci', queue('refs/heads/gh-readonly-queue/main/pr-1-a')).group,
  );
  assert.match(pr.group, /^ci-pr-\d+$/);
});
