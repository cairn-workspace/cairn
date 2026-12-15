import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FALLBACK_PACKAGES,
  fetchDesktopPackages,
  renderPackagesHtml,
  selectPreviewPackages,
} from './desktop-releases.mjs';

test('selectPreviewPackages picks highest semver .dmg and .msi and ignores updater signatures', () => {
  const assets = [
    {
      name: 'Cairn_0.1.7844_aarch64.dmg',
      size: 128_402_395,
      updated_at: '2026-12-14T09:02:30Z',
      browser_download_url:
        'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7844_aarch64.dmg',
    },
    {
      name: 'Cairn_0.1.7982_aarch64.app.tar.gz',
      size: 146_187_986,
      updated_at: '2026-12-15T09:40:45Z',
      browser_download_url:
        'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7982_aarch64.app.tar.gz',
    },
    {
      name: 'Cairn_0.1.7982_aarch64.dmg',
      size: 145_479_636,
      updated_at: '2026-12-15T09:40:45Z',
      browser_download_url:
        'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7982_aarch64.dmg',
    },
    {
      name: 'Cairn_0.1.7993_x64_en-US.msi.sig',
      size: 440,
      updated_at: '2026-12-15T10:22:42Z',
      browser_download_url:
        'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7993_x64_en-US.msi.sig',
    },
    {
      name: 'Cairn_0.1.7993_x64_en-US.msi',
      size: 146_062_332,
      updated_at: '2026-12-15T10:22:48Z',
      browser_download_url:
        'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7993_x64_en-US.msi',
    },
    {
      name: 'latest.json',
      size: 1626,
      updated_at: '2026-12-15T10:22:43Z',
      browser_download_url:
        'https://github.com/xiechimon/cairn/releases/download/desktop-preview/latest.json',
    },
  ];

  const picked = selectPreviewPackages(assets);
  assert.equal(picked.length, 2);
  assert.deepEqual(picked[0], {
    system: 'mac-arm64',
    label: 'macOS · Apple silicon',
    file: 'Cairn_0.1.7982_aarch64.dmg',
    version: 'v0.1.7982',
    sizeMb: 139,
    url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7982_aarch64.dmg',
  });
  assert.deepEqual(picked[1], {
    system: 'win-x64',
    label: 'Windows · x64',
    file: 'Cairn_0.1.7993_x64_en-US.msi',
    version: 'v0.1.7993',
    sizeMb: 139,
    url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7993_x64_en-US.msi',
  });
});

test('selectPreviewPackages falls back cleanly when a platform asset is missing', () => {
  const picked = selectPreviewPackages([
    {
      name: 'Cairn_0.1.8100_x64_en-US.msi',
      size: 150 * 1024 * 1024,
      browser_download_url:
        'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.8100_x64_en-US.msi',
    },
  ]);
  assert.equal(picked[0].file, FALLBACK_PACKAGES[0].file);
  assert.equal(picked[1].file, 'Cairn_0.1.8100_x64_en-US.msi');
  assert.equal(picked[1].version, 'v0.1.8100');
  assert.equal(picked[1].sizeMb, 150);
});

test('fetchDesktopPackages handles HTTP 200 and falls back on HTTP 500 or network error', async () => {
  const ok = await fetchDesktopPackages({
    useCache: false,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        assets: [
          {
            name: 'Cairn_0.1.8001_aarch64.dmg',
            size: 140 * 1024 * 1024,
            browser_download_url:
              'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.8001_aarch64.dmg',
          },
          {
            name: 'Cairn_0.1.8002_x64_en-US.msi',
            size: 141 * 1024 * 1024,
            browser_download_url:
              'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.8002_x64_en-US.msi',
          },
        ],
      }),
    }),
  });
  assert.equal(ok[0].file, 'Cairn_0.1.8001_aarch64.dmg');
  assert.equal(ok[1].file, 'Cairn_0.1.8002_x64_en-US.msi');

  const http500 = await fetchDesktopPackages({
    useCache: false,
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  assert.deepEqual(http500, FALLBACK_PACKAGES);

  const networkErr = await fetchDesktopPackages({
    useCache: false,
    fetchImpl: async () => {
      throw new Error('offline');
    },
  });
  assert.deepEqual(networkErr, FALLBACK_PACKAGES);
});

test('renderPackagesHtml emits mac-arm64 DMG and win-x64 MSI without stale .exe or linux links', () => {
  const html = renderPackagesHtml(FALLBACK_PACKAGES);
  assert.match(html, /^<div id="packages">.*<\/div>$/s);
  assert.ok(html.includes('data-system="mac-arm64"'));
  assert.ok(html.includes('data-system="win-x64"'));
  assert.ok(html.includes('Cairn_0.1.7982_aarch64.dmg'));
  assert.ok(html.includes('Cairn_0.1.7993_x64_en-US.msi'));
  assert.ok(html.includes('<small>v0.1.7993 · 139 MB</small>'));
  assert.ok(!html.includes('linux-x64'));
  assert.ok(!html.includes('mac-x64'));
  assert.ok(!html.includes('.exe'));
});
