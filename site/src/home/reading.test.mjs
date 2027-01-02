import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { INK, inkCss } from '../lib/ink.mjs';
import { BRAND_GLYPH } from '../../../packages/shared/src/ui-tokens/brand-mark.ts';

const read = (file) => readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
const home = read('site/src/components/Home.astro');
const config = read('site/astro.config.mjs');

test('home and reading pages select the same theme before first paint', () => {
  assert.match(home, /<SiteTheme/);
  assert.match(config, /ThemeProvider: '.\/src\/components\/SiteTheme.astro'/);
  for (const css of ['home', 'tokens']) {
    assert.doesNotMatch(
      read('site/src/styles/' + css + '.css'),
      /--(?:canvas|background|sheet|foreground|card):\s*#/,
    );
  }
  for (const theme of ['light', 'dark']) {
    for (const token of ['pen', 'marker', 'background', 'foreground', 'card', 'canvas', 'border']) {
      const value = INK[theme][token];
      assert.ok(value && inkCss.includes('--' + token + ':' + value), theme + ' ' + token);
    }
  }
});

test('reading links use native navigation with short motion only when requested', () => {
  assert.match(config, /defaultStrategy: 'hover'/);
  const css = read('site/src/styles/site-header.css')
    .split('@media (prefers-reduced-motion:no-preference)')
    .at(-1);
  assert.match(css, /::view-transition-group\(root\)/);
  assert.match(css, /view-transition-name:\s*cairn-sidebar/);
  assert.match(
    read('site/src/styles/docs.css'),
    /prefers-reduced-motion:\s*no-preference[\s\S]+scroll-behavior:\s*smooth/,
  );
});

test('README pairs a smaller brand glyph with the signature alone in both themes', () => {
  for (const theme of ['light', 'dark']) {
    const svg = read('docs/assets/readme/cairn-wordmark-' + theme + '.svg');
    assert.ok(svg.includes(BRAND_GLYPH.large.d));
    assert.ok(svg.includes(INK[theme].foreground));
    assert.ok(svg.includes(INK[theme].pen));
    assert.equal(svg.match(/<path\b/g)?.length, 2);
    const scale = Number(svg.match(/scale\(([\d.]+)\)/)?.[1]);
    const weight = scale * BRAND_GLYPH.large.band;
    const signatureWeight = Number(svg.match(/<g [^>]+stroke-width="([\d.]+)"/)?.[1]);
    assert.ok(weight > 0 && weight <= signatureWeight * 1.25);
  }
});

test('both README headers go directly from the tagline to the navigation', () => {
  for (const file of ['README.md', 'README.zh.md']) {
    const banner = read(file).split('</div>')[0];
    assert.match(banner, /<\/strong><\/p>\s*<p>\s*<a href=/);
    assert.match(banner, /<a href="\.\/README(?:\.zh)?\.md">/);
    assert.doesNotMatch(banner, /<b>(?:简体中文|English)<\/b>|拆成|splits the work/);
  }
});

test('the language control opens the sibling article for every translated manual entry', async () => {
  const { manual, alternatePage } = await import('../lib/manual.mjs');
  const en = manual('en').homeGroups.flatMap((group) => group.entries);
  const zh = manual('zh').homeGroups.flatMap((group) => group.entries);
  assert.equal(en.length, zh.length);
  assert.equal(alternatePage('/guides/claude-code-subscribers/'), '/zh-cn/guides/');
  for (const [i, entry] of en.entries()) {
    assert.equal(alternatePage(entry.href), zh[i].href);
    assert.equal(alternatePage(zh[i].href), entry.href);
  }
  assert.match(read('site/src/components/SiteHeader.astro'), /<LanguageLink header/);
});

test('the header and mobile menu use the same active theme', () => {
  const header = read('site/src/components/SiteHeader.astro');
  assert.match(header, /starlight-theme-select select/);
  assert.match(header, /select.value = next/);
});

test('the mobile language link uses the same destination as the header', () => {
  assert.match(config, /LanguageSelect: '.\/src\/components\/LanguageLink.astro'/);
  assert.match(read('site/src/components/LanguageLink.astro'), /alternatePage\(Astro.url.pathname\)/);
});

test('the shared menu keeps the homepage demo and the eval library as separate destinations', () => {
  const header = read('site/src/components/SiteHeader.astro');
  const menu = header.match(/<nav id="nav"[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? '';
  assert.match(menu, /href=\{evalHref\}/);
  assert.match(menu, /href=\{[^}]*'#demo'\}/);
});
