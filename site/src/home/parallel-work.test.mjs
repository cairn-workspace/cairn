import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENTS } from '../lib/agents.mjs';
import { dispatch } from './dispatch.js';

test('the first three assignments appear side by side before the first delivery finishes', () => {
  const queue = dispatch(12, AGENTS.length);
  for (let i = 0; i < 3; i++) queue.step(350);
  assert.equal(queue.working(), 3);
  assert.deepEqual(queue.news(), queue.jobs());
});

test('the sample keeps live jobs in place and releases finished rows', () => {
  const queue = dispatch(12, AGENTS.length);
  const phases = new Set();
  let previous = [];
  const seen = new Set();
  for (let ms = 0; ms < 60000; ms += 50) {
    queue.step(50);
    const rows = queue.news();
    assert.ok(rows.length <= 3);
    assert.equal(new Set(rows.map((job) => job.desk)).size, rows.length);
    for (const job of rows) {
      assert.ok(queue.jobs().includes(job), 'the row must still have an icon');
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
  const queue = dispatch(12, AGENTS.length);
  for (const desk of [0, 2, 5, 7, 8]) queue.send(desk, true);
  assert.equal(queue.working(), 5);
  assert.equal(queue.news().length, 3);
  assert.equal(new Set(queue.news().map((job) => job.task)).size, 3);
  for (const job of queue.news()) assert.ok(queue.progress(job) > 0 && queue.progress(job) < 1);
});

test('different jobs advance independently and finish on the same frame as their icon', () => {
  const queue = dispatch(12, AGENTS.length);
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

test('the live queue visits exactly the rendered icons, even with a partial last row', () => {
  for (const count of [0, 1, 5, AGENTS.length, AGENTS.length + 2]) {
    const queue = dispatch(12, count);
    const visited = new Set();
    for (let i = 0; i < 180; i++) {
      queue.step(350);
      for (const job of queue.jobs()) visited.add(job.desk);
    }
    assert.deepEqual(visited, new Set(Array.from({ length: count }, (_, i) => i)));
  }
});

test('the paused scene only fills existing seats and preserves work on repeated pauses', () => {
  for (const count of [0, 1, 5, AGENTS.length]) {
    const queue = dispatch(12, count);
    queue.still();
    const desks = queue.jobs().map((job) => job.desk);
    assert.equal(new Set(desks).size, Math.min(count, 9));
    assert.ok(desks.every((seat) => seat >= 0 && seat < count));
    const jobs = [...queue.jobs()];
    queue.still();
    assert.deepEqual(queue.jobs(), jobs);
  }
});

test('the featured agents match the three visible assignments through each handoff', () => {
  const queue = dispatch(12, AGENTS.length);
  for (let i = 0; i < 600; i++) {
    queue.step(100, Math.min(1, i / 20));
    const rows = queue.news();
    const featured = queue.jobs().filter((job) => queue.featured(job));
    assert.deepEqual(featured.map((j) => j.id).sort(), rows.map((j) => j.id).sort());
    for (const job of featured) {
      if (job.worker != null && job.phase !== 'done') {
        assert.ok(queue.jobs().some((worker) => worker.id === job.worker));
      }
    }
  }
});

test('live and reduced-motion views open with the registration fix, notes and mobile test', () => {
  for (const still of [false, true]) {
    const queue = dispatch(12, AGENTS.length);
    if (still) queue.still();
    else for (let i = 0; i < 15; i++) queue.step(100, 1);
    const [repair, notes, test] = queue.news();
    assert.equal(AGENTS[repair.desk].id, 'claude');
    assert.equal(AGENTS[notes.desk].id, 'opencode');
    assert.equal(AGENTS[test.desk].id, 'codex');
    assert.equal(test.worker, repair.id);
    assert.deepEqual([repair.task, notes.task, test.task], [0, 1, 2]);
  }
});
