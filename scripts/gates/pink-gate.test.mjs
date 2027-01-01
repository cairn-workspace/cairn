import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import nativeTokens from '../../apps/nsh/tokens.json' with { type: 'json' };
import { INK, inkCss } from '../../site/src/lib/ink.mjs';
import { ART, stale } from '../site/paint-readme-art.mjs';

const ROOT = resolve(import.meta.dirname, '../..');
const SOURCE = 'apps/nsh/tokens.json';
const TEXT = /\.(?:astro|css|html|js|json|md|mdx|mjs|svg|ts|tsx)$/;
const COLOR = /#[\da-f]{6}/gi;

const tracked = (...paths) =>
  execFileSync('git', ['ls-files', '--', ...paths], { cwd: ROOT, encoding: 'utf8' })
    .split('\n')
    .filter((file) => TEXT.test(file));
const read = (file) => readFileSync(resolve(ROOT, file), 'utf8');

test(`the pink is written in ${SOURCE} and nowhere else`, () => {
  const pinks = Object.values(nativeTokens.cssVars)
    .flatMap(({ pen, marker }) => [pen, marker])
    .map((color) => color.slice(0, 7).toLowerCase());
  const painted = new Set([SOURCE, ...ART.map(({ file }) => file)]);
  const copies = tracked('apps/nsh', 'site', 'docs', 'packages/shared/src', '*.md')
    .filter((file) => !painted.has(file))
    .filter((file) => (read(file).match(COLOR) ?? []).some((c) => pinks.includes(c.toLowerCase())));
  assert.deepEqual(copies, [], 'use var(--pen) or var(--marker)');
});

test('the homepage and reading pages keep brand accents in one palette', () => {
  const STATUS = ['--running', '--running-ink', '--danger', '--danger-soft'];
  const vivid = (hex) => {
    const channels = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16));
    return Math.max(...channels) - Math.min(...channels) > 24;
  };
  const strays = tracked('site/src/styles', 'site/src/home', 'site/src/components', 'site/src/lib')
    .filter((file) => !file.endsWith('.test.mjs') && file !== 'site/src/lib/ink.mjs')
    .flatMap((file) =>
      read(file)
        .split('\n')
        .filter((line) => !STATUS.some((name) => line.trim().startsWith(`${name}:`)))
        .filter((line) => !line.startsWith('.tip-bar{'))
        .flatMap((line) => (line.match(COLOR) ?? []).filter(vivid).map((hex) => `${file}: ${hex}`)),
    );
  assert.deepEqual(strays, []);
});

test('home and docs use the same public palette before first paint', () => {
  for (const { pen, marker } of Object.values(INK)) {
    assert.ok(inkCss.includes(`--pen:${pen};--marker:${marker}`));
  }
  assert.match(read('site/src/components/Home.astro'), /set:html=\{inkCss\}/);
  assert.match(read('site/astro.config.mjs'), /tag: 'style', content: inkCss/);
});

test('the README logo and architecture diagrams carry the site palette', () => {
  assert.deepEqual(stale(), [], 'run node scripts/site/paint-readme-art.mjs');
});
