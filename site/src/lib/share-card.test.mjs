import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const SITE_ROOT = resolve(import.meta.dirname, '../..');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readPngDimensions(filePath) {
  const buf = readFileSync(filePath);
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), `${filePath} must be a valid PNG`);
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

function walkSources(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.astro') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSources(full, out);
    } else if (!entry.name.endsWith('.test.mjs')) {
      out.push(full);
    }
  }
  return out;
}

test('share card assets exist in both languages at 1200x630 and the old file is removed', () => {
  assert.equal(existsSync(join(SITE_ROOT, 'public/img/share-card-en.png')), false);
  for (const name of ['share-en.png', 'share-zh.png']) {
    const file = join(SITE_ROOT, 'public/img', name);
    assert.ok(existsSync(file), `${name} must exist`);
    assert.deepEqual(readPngDimensions(file), { width: 1200, height: 630 });
  }
});

test('no site source or config file refers to the old share-card-en.png asset', () => {
  const offenders = [];
  for (const file of [join(SITE_ROOT, 'astro.config.mjs'), ...walkSources(join(SITE_ROOT, 'src'))]) {
    if (readFileSync(file, 'utf8').includes('share-card-en.png')) {
      offenders.push(relative(SITE_ROOT, file));
    }
  }
  assert.deepEqual(offenders, []);
});

test('share card helper resolves locale-specific og:image and twitter:image metadata', async () => {
  const { shareCardImageUrl, shareCardHeadEntries } = await import('./share-card.mjs');
  assert.equal(shareCardImageUrl('https://cairne.org', 'en'), 'https://cairne.org/img/share-en.png');
  assert.equal(shareCardImageUrl('https://cairne.org', 'root'), 'https://cairne.org/img/share-en.png');
  assert.equal(shareCardImageUrl('https://cairne.org', undefined), 'https://cairne.org/img/share-en.png');
  assert.equal(shareCardImageUrl('https://cairne.org', 'zh'), 'https://cairne.org/img/share-zh.png');
  assert.equal(shareCardImageUrl('https://cairne.org', 'zh-cn'), 'https://cairne.org/img/share-zh.png');

  const zhHead = shareCardHeadEntries('https://cairne.org', 'zh-cn');
  assert.deepEqual(
    zhHead.map((entry) => entry.attrs),
    [
      { property: 'og:image', content: 'https://cairne.org/img/share-zh.png' },
      { property: 'og:image:width', content: '1200' },
      { property: 'og:image:height', content: '630' },
      { name: 'twitter:image', content: 'https://cairne.org/img/share-zh.png' },
    ],
  );
});

test('Home.astro and docs middleware wire locale-specific share card metadata', () => {
  const home = readFileSync(join(SITE_ROOT, 'src/components/Home.astro'), 'utf8');
  assert.match(home, /shareCardImageUrl/);
  assert.match(home, /property="og:image"\s+content=\{shareImage\}/);
  assert.match(home, /name="twitter:image"\s+content=\{shareImage\}/);

  const middleware = readFileSync(join(SITE_ROOT, 'src/lib/manual-sidebar.mjs'), 'utf8');
  assert.match(middleware, /shareCardHeadEntries/);
  assert.match(middleware, /route\.head/);
});
