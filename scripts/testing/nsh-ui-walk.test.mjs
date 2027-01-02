import assert from 'node:assert/strict';
import { test } from 'node:test';
import { plan, readWalks, seedOfDay } from './nsh-ui-walk.mjs';

test('the walks of a night are split without gaps, and no two nights share a seed', () => {
  for (const walks of [1, 3, 4, 10, 120]) {
    const seeds = plan({ seed: 500, walks }).flatMap((part) =>
      Array.from({ length: part.walks }, (_, i) => part.seed + i),
    );
    assert.deepEqual(
      seeds,
      Array.from({ length: walks }, (_, i) => 500 + i),
    );
  }
  const day = Date.UTC(2027, 0, 2);
  assert.ok(seedOfDay(day + 86_400_000) - seedOfDay(day) >= 1000);
});

test('a failed walk is read with its seed, its problem and its steps', () => {
  const { passed, failed } = readWalks(`warn something
✓ feature-map/UiWalk1-0.test.tsx › walk 7: everyday actions (3.2s)
✗ feature-map/UiWalk1-0.test.tsx › walk 8: everyday actions (4.9s)
    the composer of the worker is gone
    after:
      1. open the worker's task
      2. switch to dark
    at walk (feature-map/random-walk.ts:173:109)
    on screen: "Coordinator"
error 2 tests: 1 passed, 1 failed
`);
  assert.equal(passed, 1);
  assert.deepEqual(failed, [
    {
      seed: 8,
      problem: 'the composer of the worker is gone',
      steps: ["1. open the worker's task", '2. switch to dark'],
    },
  ]);
});
