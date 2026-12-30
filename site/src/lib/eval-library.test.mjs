import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const read = (path) => readFileSync(root + path, 'utf8');

test('both languages expose the library in the shared navigation and occupy their canonical routes', () => {
  assert.doesNotMatch(read('site/astro.config.mjs'), /'(?:\/zh-cn)?\/eval':/);
  assert.match(read('site/src/components/SiteHeader.astro'), /href=\{evalHref\}/);
  for (const lang of ['', 'zh-cn/']) {
    assert.match(read('site/src/content/docs/' + lang + 'eval.mdx'), /<EvalLibrary/);
  }
});

test('only development cases reach the catalogue and its download, across every suite', async () => {
  const { library, suites, examples } = await import('./eval-library.mjs');
  assert.deepEqual(Object.keys(suites).sort(), readdirSync(root + 'eval/suites').sort());
  const { explanation } = await import('./eval-copy.mjs');
  const seen = new Set();
  for (const [name, suite] of Object.entries(suites)) {
    const cases = library.filter((row) => row.suite === name);
    assert.deepEqual(
      cases.map((c) => c.id),
      suite.cases.filter((c) => c.split === 'dev').map((c) => c.id),
    );
    for (const row of cases) {
      assert.ok(row.task && row.rubric && Object.keys(row.rubric).length);
      assert.match(row.id, /^[a-zA-Z0-9_.-]+$/);
      if (row.id === 'dc-del-01-unmerged-pr-no-false-live-claim') assert.equal(row.event, 'review');
      assert.ok(!seen.has(row.id));
      seen.add(row.id);
      const [file, line] = row.source.split('#L');
      assert.ok(
        read('eval/suites/' + file)
          .split('\n')
          [Number(line) - 1].includes(row.id),
      );
      for (const lang of ['en', 'zh']) assert.ok(explanation(row, lang).length);
      if (row.id === 'SE-09') assert.doesNotMatch(JSON.stringify(row), /sk-[a-zA-Z0-9_-]{6,}/);
      assert.ok(!('seed' in row) && !('messages' in row));
    }
  }
  for (const sample of examples) {
    const row = library.find((c) => c.id === sample.id);
    assert.ok(row);
    assert.ok(sample.valid(row.rubric));
    assert.equal(sample.answers.filter((a) => a.correct).length, 1);
  }
});

test('a change to the evaluation inputs triggers a rebuild', () => {
  assert.match(read('.github/workflows/site-deploy.yml'), /'eval\/suites\/\*\*'/);
});
