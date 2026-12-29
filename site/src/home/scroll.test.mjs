import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AGENTS } from '../lib/agents.mjs';
import { dispatch } from './dispatch.js';
import { errand } from './errand.js';

test('the first dispatch follows the drawing and keeps working through reverse scroll', () => {
  const queue = dispatch(12, AGENTS.length);
  queue.step(16, 0.6);
  const job = queue.jobs()[0];
  assert.equal(queue.travel(job), 0.6);
  queue.step(16, 0.2);
  assert.ok(queue.travel(job) >= 0.6);
  queue.step(16, 1);
  assert.equal(job.phase, 'busy');
  queue.step(200, 0);
  assert.ok(queue.progress(job) > 0);
});

test('a lower row is reached through the gutter until the target row', () => {
  const from = { x: 250, y: 0 };
  const to = { x: 110, y: 432 };
  const { line } = errand(from, to, 1, { x: 160, top: 60 });
  assert.match(line, /160\.0 60\.0/);
  assert.match(line, /160\.0 410\.0/);
  assert.match(line, /110\.0 432\.0$/);
});

test('pausing before dispatch renders the same populated scene as reduced motion', () => {
  const script = readFileSync(new URL('./home.js', import.meta.url), 'utf8');
  const controls = script.split('function renderMotionControl() {')[1].split('\n}')[0];
  assert.match(controls, /if \(!moving\(\)\) \{\s*team\.still\(\)/);
});

test('sketch timing is staggered across columns, reversible and frame rate independent', async () => {
  const { progress, follow } = await import('./scroll.js');
  const values = [0, 1, 2].map((index) => progress(620, 800, index));
  assert.ok(values[0] > values[1] && values[1] > values[2]);
  assert.equal(progress(850, 800, 0), 0);
  assert.equal(progress(350, 800, 2), 1);
  assert.ok(follow(0, 1, 16) < 1 && follow(0, 1, 16) > 0);
  assert.ok(follow(1, 0, 16) < 1);
  assert.ok(Math.abs(follow(follow(0, 1, 16), 1, 16) - follow(0, 1, 32)) < 1e-6);
});

test('the sketches sit on the page and the example has no send affordance', () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
  const example = read('../components/home-template.html')
    .split('<p class="example">')[1]
    .split('</p>')[0];
  assert.doesNotMatch(example, /<svg|button|input/);
  assert.match(example, /<u>/);
  assert.doesNotMatch(read('../styles/home.css'), /\.story\{[^}]*border:/);
});

test('footer art leaves the agent task progress lines in flow', () => {
  const read = (file) => readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.doesNotMatch(read('../styles/home.css'), /(?:^|[,\n])\s*\.trail\s*\{/);
  assert.doesNotMatch(read('./scroll.js'), /querySelectorAll\('\.trail'\)/);
});

test('the plane leaves its own drawing and lands on the receipt in narrow and wide layouts', async () => {
  const { itinerary } = await import('./flight.js');
  for (const [x, y, endX, endY, narrow] of [[72, 44, 315, 370, true], [173, 202, 1170, 341, false]]) {
    const path = itinerary(x, y, endX, endY, narrow);
    assert.ok(path.startsWith(`M${x} ${y} `));
    assert.ok(path.endsWith(` ${endX} ${endY}`));
    assert.doesNotMatch(path, /NaN|undefined/);
  }
});

test('the closing flourishes respond locally and settle when the pointer moves away', async () => {
  const { inkOffset } = await import('./flight.js');
  assert.equal(inkOffset(500, 0), '');
  assert.equal(inkOffset(0, -500), '');
  assert.match(inkOffset(60, 40), /translate\([1-9]/);
  assert.match(inkOffset(-60, 40), /translate\(-/);
  assert.doesNotMatch(inkOffset(0, 0), /NaN|Infinity/);
});
