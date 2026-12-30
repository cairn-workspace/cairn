import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');

for (const [prefix, lang] of [['', 'en'], ['zh-cn/', 'zh']]) {
  test('the brand and product have separate URLs in ' + lang, () => {
    assert.ok(read('pages/' + prefix + 'index.astro').includes('<Home lang="' + lang + '"'));
    assert.ok(read('pages/' + prefix + 'product.astro').includes('<Home lang="' + lang + '" product'));
  });
}

test('both pages use the project glyph and a static sea behind the canvas', () => {
  const home = read('components/Home.astro');
  assert.ok(home.includes('<Mark size={34}'));
  assert.ok(home.includes('id="ocean"'));
  for (const theme of ['day', 'night']) {
    assert.ok(read('styles/home.css').includes(theme + '.webp'));
  }
});
