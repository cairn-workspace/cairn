import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  DOGFOOD_BACKLOG_CHAINS,
  GOLDEN_JOURNEYS,
  UI_REGRESSION_CHECKS,
} from './eval-board-data.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path) => readFileSync(root + path, 'utf8');

test('both languages expose the eval route in the shared navigation and occupy their canonical routes', () => {
  assert.doesNotMatch(read('site/astro.config.mjs'), /'(?:\/zh-cn)?\/eval':/);
  assert.match(read('site/src/components/SiteHeader.astro'), /href=\{evalHref\}/);
  for (const lang of ['', 'zh-cn/']) {
    assert.match(read('site/src/content/docs/' + lang + 'eval.mdx'), /<EvalLibrary/);
  }
});

test('site deploy workflow builds the eval session viewer and avoids legacy eval/suites/', () => {
  const workflow = read('.github/workflows/site-deploy.yml');
  assert.doesNotMatch(workflow, /eval\/suites\//);
  assert.doesNotMatch(workflow, /@cairn\/eval/);
  assert.match(workflow, /scripts\/site\/build-eval-viewer\.mjs/);
});

test('golden eval archive includes 10 journeys, 10 dogfooding chains, and 4 UI regressions', () => {
  assert.equal(GOLDEN_JOURNEYS.length, 10);
  assert.equal(DOGFOOD_BACKLOG_CHAINS.length, 10);
  assert.equal(UI_REGRESSION_CHECKS.length, 4);
  assert.ok(existsSync(root + 'eval/golden/catalog.md'));
  assert.ok(existsSync(root + 'eval/golden/run-golden-cli.mts'));
});

test('archived eval session snapshots are valid JSON and stay under 500 KB each', () => {
  const maxBytes = 500 * 1024;
  for (let i = 1; i <= 10; i += 1) {
    const id = `G${String(i).padStart(2, '0')}`;
    const rel = `site/public/eval-sessions/${id}.json`;
    const full = root + rel;
    assert.ok(existsSync(full), `missing ${rel}`);
    assert.ok(statSync(full).size <= maxBytes, `${rel} exceeds 500 KB`);
    const parsed = JSON.parse(read(rel));
    assert.equal(parsed.caseId, id);
  }
  const index = JSON.parse(read('site/public/eval-sessions/index.json'));
  assert.equal(index.total, 10);
  assert.equal(index.cases.length, 10);
});
