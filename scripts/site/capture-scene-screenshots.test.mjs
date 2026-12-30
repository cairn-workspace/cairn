import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { SCENE_SCREENSHOT_TARGETS } from './capture-scene-screenshots.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

function readWebpDimensions(filePath) {
  const buf = readFileSync(filePath);
  assert.equal(buf.subarray(0, 4).toString('ascii'), 'RIFF', `${filePath} must start with RIFF`);
  assert.equal(buf.subarray(8, 12).toString('ascii'), 'WEBP', `${filePath} must be WEBP`);
  const chunk = buf.subarray(12, 16).toString('ascii');
  if (chunk === 'VP8X') {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width, height };
  }
  if (chunk === 'VP8 ') {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return { width, height };
  }
  if (chunk === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  throw new Error(`Unsupported WebP chunk ${chunk} in ${filePath}`);
}

test('manifest generates both homepage window stills and README hero stills from ProductScene', () => {
  const byOutput = new Map(SCENE_SCREENSHOT_TARGETS.map((entry) => [entry.output, entry]));

  for (const lang of ['en', 'zh']) {
    for (const colorScheme of ['light', 'dark']) {
      const wide = byOutput.get(`site/public/img/window-${lang}-${colorScheme}.webp`);
      assert.ok(wide, `missing wide homepage target for ${lang}/${colorScheme}`);
      assert.equal(wide.lang, lang);
      assert.equal(wide.colorScheme, colorScheme);
      assert.deepEqual(wide.viewport, { width: 1088, height: 660 });

      const narrow = byOutput.get(`site/public/img/window-${lang}-${colorScheme}-narrow.webp`);
      assert.ok(narrow, `missing narrow homepage target for ${lang}/${colorScheme}`);
      assert.equal(narrow.lang, lang);
      assert.equal(narrow.colorScheme, colorScheme);
      assert.deepEqual(narrow.viewport, { width: 358, height: 560 });
    }
  }

  for (const lang of ['en', 'zh']) {
    for (const colorScheme of ['light', 'dark']) {
      const hero = byOutput.get(`docs/assets/readme/hero-${lang}-${colorScheme}.webp`);
      assert.ok(hero, `missing README hero target for ${lang}/${colorScheme}`);
      assert.equal(hero.lang, lang);
      assert.equal(hero.colorScheme, colorScheme);
      assert.deepEqual(hero.viewport, { width: 1088, height: 660 });
    }
  }
});

test('site/OPERATIONS.md documents the single command that generates both homepage and README pictures', () => {
  const ops = readFileSync(resolve(REPO_ROOT, 'site/OPERATIONS.md'), 'utf8');
  assert.match(ops, /node scripts\/site\/capture-scene-screenshots\.mjs/);
  assert.match(ops, /docs\/assets\/readme\/hero-\*\.webp/);
  assert.match(ops, /site\/public\/img\/window-\*\.webp/);
});

test('README hero stills match the homepage window dimensions from the shared ProductScene', () => {
  for (const lang of ['en', 'zh']) {
    for (const colorScheme of ['light', 'dark']) {
      const siteDims = readWebpDimensions(
        resolve(REPO_ROOT, `site/public/img/window-${lang}-${colorScheme}.webp`),
      );
      const readmeDims = readWebpDimensions(
        resolve(REPO_ROOT, `docs/assets/readme/hero-${lang}-${colorScheme}.webp`),
      );
      assert.deepEqual(siteDims, { width: 2176, height: 1320 });
      assert.deepEqual(readmeDims, siteDims);
    }
  }
});

test('the website opens and closes the same registration incident in both languages', async () => {
  const { registrationStory } = await import('./registration-story.mjs');
  const { zhCNScene } = await import('../../apps/nsh/src/i18n/zh-CN/scene.ts');
  const { enUSScene } = await import('../../apps/nsh/src/i18n/en-US/scene.ts');
  for (const [original, locale, topic] of [
    [zhCNScene, 'zh-CN', /注册/],
    [enUSScene, 'en-US', /sign.up/i],
  ]) {
    const script = registrationStory(original, locale);
    assert.deepEqual(Object.keys(script), Object.keys(original));
    for (const [key, text] of Object.entries(script)) {
      assert.ok(text.length, key);
      assert.doesNotMatch(text, /杭州|Boston|高铁|trains/i);
      const tokens = (line) => line.match(/{\w+}/g)?.sort() ?? [];
      assert.deepEqual(tokens(text), tokens(original[key]), key);
    }
    for (const key of ['scene.earlierReply', 'scene.ask', 'scene.answer.lead']) {
      assert.match(script[key], topic);
    }
    assert.equal(script['scene.answer.stops'].split('|').length, 9);
    assert.notEqual(script['scene.ask'], original['scene.ask']);
  }
});
