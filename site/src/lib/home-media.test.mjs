import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  HOMEPAGE_MEDIA_ASSETS,
  auditHomepageMediaAssets,
  resolveHomepageHeroMedia,
} from './home-media.mjs';

const SITE_PUBLIC = resolve(import.meta.dirname, '../../public');

test('switches homepage hero to video when promo.mp4 exists and falls back to simulated window otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-site-media-'));
  try {
    const fallbackEn = resolveHomepageHeroMedia({ publicDir: dir, lang: 'en', theme: 'light' });
    assert.equal(fallbackEn.mode, 'simulated');
    assert.equal(fallbackEn.poster, '/img/parallel-light.webp');
    assert.equal(fallbackEn.quickstartHref, '/docs/quickstart/');

    mkdirSync(join(dir, 'media'), { recursive: true });
    writeFileSync(join(dir, 'media/promo.mp4'), 'stub');

    const videoZh = resolveHomepageHeroMedia({ publicDir: dir, lang: 'zh', theme: 'dark' });
    assert.equal(videoZh.mode, 'video');
    assert.equal(videoZh.src, '/media/promo.mp4');
    assert.equal(videoZh.poster, '/img/parallel-dark.webp');
    assert.equal(videoZh.quickstartHref, '/zh-cn/docs/quickstart/');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('audits real site/public screenshots so all Light/Dark pairs exist', () => {
  const audit = auditHomepageMediaAssets(SITE_PUBLIC);
  assert.deepEqual(audit.missingScreenshots, []);
  assert.equal(HOMEPAGE_MEDIA_ASSETS.screenshots.length, 3);
  assert.equal(typeof audit.hasPromoVideo, 'boolean');
});
