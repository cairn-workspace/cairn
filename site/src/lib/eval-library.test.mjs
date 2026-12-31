import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path) => readFileSync(root + path, 'utf8');

test('both languages keep canonical eval routes and link the demo from navigation', () => {
  assert.doesNotMatch(read('site/astro.config.mjs'), /'(?:\/zh-cn)?\/eval':/);
  assert.match(read('site/src/components/SiteHeader.astro'), /#demo/);
  for (const lang of ['', 'zh-cn/']) {
    assert.match(read('site/src/content/docs/' + lang + 'eval.mdx'), /<EvalLibrary/);
  }
});

test('site deploy workflow no longer depends on removed legacy eval/suites/', () => {
  const workflow = read('.github/workflows/site-deploy.yml');
  assert.doesNotMatch(workflow, /eval\/suites\//);
  assert.doesNotMatch(workflow, /@cairn\/eval/);
});
