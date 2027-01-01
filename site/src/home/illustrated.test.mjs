import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (file) => readFileSync(new URL('../' + file, import.meta.url), 'utf8');
const template = read('components/home-template.html');
const styles = read('styles/home.css');

test('the illustrated homepage includes its own walkthrough and release picker', () => {
  const page = read('components/Home.astro');
  assert.ok(page.includes('renderPartials'));
  for (const section of [
    'intro',
    'demo',
    'agents',
    'machines',
    'guides',
    'download',
    'versions',
    'packages',
  ]) {
    assert.ok(template.includes('id="' + section + '"'), section);
  }
  assert.doesNotMatch(page, /id="ocean"|productHref/);
});

test('the hero has one way to choose another version and no preset channel', () => {
  const hero = template.split('<section id="demo"')[0];
  assert.match(hero, /class="get"/);
  assert.equal(hero.match(/class="all-downloads"/g)?.length, 1);
  assert.doesNotMatch(hero, /downloadPair|data-open-channel|canary-cta/);
});

test('primary controls share a fill distinct from the release selection', () => {
  assert.match(styles, /--download-fill:/);
  for (const selector of [
    '.cta .get',
    '#packages .package .download',
    '#retry',
  ]) {
    assert.ok(
      styles.split('}').some(
        (rule) =>
          rule
            .split('{')[0]
            .split(',')
            .some((s) => s.trim() === selector) && rule.includes('background:var(--download-fill)'),
      ),
      selector,
    );
  }
});

for (const path of ['pages/product.astro', 'pages/zh-cn/product.astro']) {
  test(path + ' retains the original query and section when returning to the homepage', () => {
    assert.match(read(path), /ProductRedirect/);
    assert.match(read('components/ProductRedirect.astro'), /location\.search \+ location\.hash/);
  });
}

test('the main download choice is visible before optional setup instructions', () => {
  const extra = template.split('<details class="install-options">')[1]?.split('</details>')[0];
  assert.ok(extra?.includes('id="terminal-install"'));
  assert.ok(extra.includes('class="sheet-foot"'));
  assert.ok(template.indexOf('id="packages"') < template.indexOf(extra));
  assert.doesNotMatch(extra, /id="packages"|id="channel-tabs"/);
});

test('the download animation stays inside its own small corner in the install dialog', () => {
  assert.match(styles, /#thanks \.arrival\{[^}]*width:104px/);
  assert.match(styles, /#arrival-plane\{position:absolute;[^}]*width:36px/);
});
