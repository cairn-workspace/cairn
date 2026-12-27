import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatch } from './dispatch.js';

test('the first three assignments appear side by side before the first delivery finishes', () => {
  const queue = dispatch(12);
  for (let i = 0; i < 3; i++) queue.step(350);
  assert.equal(queue.working(), 3);
  assert.deepEqual(queue.news(), queue.jobs());
});

test('the sample keeps live jobs in place and releases finished rows', () => {
  const queue = dispatch(12);
  const phases = new Set();
  let previous = [];
  const seen = new Set();
  for (let ms = 0; ms < 60000; ms += 50) {
    queue.step(50);
    const rows = queue.news();
    assert.ok(rows.length <= 3);
    assert.equal(new Set(rows.map((job) => job.desk)).size, rows.length);
    for (const job of rows) {
      assert.ok(queue.jobs().includes(job), 'the row must still have a monitor');
      phases.add(job.phase);
      seen.add(job.desk);
    }
    for (const job of previous) {
      if (queue.jobs().includes(job)) assert.ok(rows.includes(job), 'no early eviction');
    }
    previous = [...rows];
  }
  assert.deepEqual(phases, new Set(['sent', 'busy', 'done']));
  assert.ok(seen.size > 3);
});

test('a still illustration shows three different tasks with visible ink', () => {
  const queue = dispatch(12);
  for (const desk of [0, 2, 5, 7, 8]) queue.send(desk, true);
  assert.equal(queue.working(), 5);
  assert.equal(queue.news().length, 3);
  assert.equal(new Set(queue.news().map((job) => job.task)).size, 3);
  for (const job of queue.news()) assert.ok(queue.progress(job) > 0 && queue.progress(job) < 1);
});

test('different jobs advance independently and finish on the same frame as their monitor', () => {
  const queue = dispatch(12);
  queue.send(0);
  queue.send(2);
  const [a, b] = queue.jobs();
  assert.equal(queue.progress(a), 0);
  queue.step(1350);
  queue.step(2100);
  assert.equal(queue.progress(a), 0.5);
  assert.ok(queue.progress(b) < queue.progress(a));
  queue.step(2100);
  assert.equal(a.phase, 'done');
  assert.equal(queue.progress(a), 1);
  assert.equal(b.phase, 'busy');
  assert.ok(queue.progress(b) < 1);
});
