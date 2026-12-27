import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const ROOT = resolve(import.meta.dirname, '../..');

function extractHeroPicture(file) {
  const md = readFileSync(resolve(ROOT, file), 'utf8');
  const darkMatch = md.match(
    /<source\s+media="\(prefers-color-scheme:\s*dark\)"\s+srcset="([^"]+hero[^"]+)"/,
  );
  const lightMatch = md.match(/<img\s+alt="([^"]+)"\s+src="([^"]+hero[^"]+)"/);
  return {
    dark: darkMatch?.[1] ?? null,
    light: lightMatch?.[2] ?? null,
    alt: lightMatch?.[1] ?? null,
  };
}

test('README.md and README.zh.md use separate language-matched light and dark hero images', () => {
  const en = extractHeroPicture('README.md');
  const zh = extractHeroPicture('README.zh.md');

  assert.ok(en.light && en.dark, 'README.md must declare light and dark hero images');
  assert.ok(zh.light && zh.dark, 'README.zh.md must declare light and dark hero images');
  assert.notEqual(en.light, en.dark, 'README.md light and dark hero paths must differ');
  assert.notEqual(zh.light, zh.dark, 'README.zh.md light and dark hero paths must differ');
  assert.notEqual(
    en.light,
    zh.light,
    'README.md and README.zh.md must not share the same light hero image',
  );
  assert.notEqual(
    en.dark,
    zh.dark,
    'README.md and README.zh.md must not share the same dark hero image',
  );

  for (const rel of [en.light, en.dark, zh.light, zh.dark]) {
    const abs = resolve(ROOT, rel);
    assert.ok(existsSync(abs), `Missing hero image: ${rel}`);
    assert.ok(statSync(abs).size <= 500_000, `Hero image exceeds 500KB limit: ${rel}`);
  }

  assert.ok(
    en.alt && en.alt.length >= 20 && !/[\u4e00-\u9fff]/.test(en.alt),
    'README.md hero alt must be descriptive English',
  );
  assert.ok(
    zh.alt && zh.alt.length >= 10 && /[\u4e00-\u9fff]/.test(zh.alt),
    'README.zh.md hero alt must be descriptive Chinese',
  );
});
