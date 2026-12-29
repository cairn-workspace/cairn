import assert from 'node:assert/strict';
import test from 'node:test';
import siteConfig from '../../../packages/shared/src/ui-tokens/site-config.json' with { type: 'json' };
import {
  FALLBACK_PACKAGES,
  fetchDesktopPackages,
  renderPackagesHtml,
  selectChannelRelease,
  selectPreviewPackages,
} from './desktop-releases.mjs';

const BASE = `${siteConfig.githubRepoUrl}/releases/download/${siteConfig.desktopReleaseTag}`;

test('selectPreviewPackages picks latest DMGs and Windows installer and ignores updater signatures', () => {
  const assets = [
    {
      name: 'Cairn-0.1.7844-darwin-arm64.dmg',
      size: 128_402_395,
      updated_at: '2026-12-14T09:02:30Z',
      browser_download_url: `${BASE}/Cairn-0.1.7844-darwin-arm64.dmg`,
    },
    {
      name: 'Cairn_0.1.7982_aarch64.app.tar.gz',
      size: 146_187_986,
      updated_at: '2026-12-15T09:40:45Z',
      browser_download_url: `${BASE}/Cairn_0.1.7982_aarch64.app.tar.gz`,
    },
    {
      name: 'Cairn-0.1.7982-darwin-arm64.dmg',
      size: 145_479_636,
      updated_at: '2026-12-15T09:40:45Z',
      browser_download_url: `${BASE}/Cairn-0.1.7982-darwin-arm64.dmg`,
    },
    {
      name: 'Cairn-0.1.9802-darwin-x64.dmg',
      size: 96_000_000,
      updated_at: '2026-12-26T09:00:00Z',
      browser_download_url: `${BASE}/Cairn-0.1.9802-darwin-x64.dmg`,
    },
    {
      name: 'Cairn-0.1.9803-darwin-x64.dmg',
      size: 97_190_581,
      updated_at: '2026-12-27T09:00:00Z',
      browser_download_url: `${BASE}/Cairn-0.1.9803-darwin-x64.dmg`,
    },
    {
      name: 'Cairn-0.1.9426-windows-x86_64-setup.exe',
      size: 142_000_000,
      updated_at: '2026-12-20T10:00:00Z',
      browser_download_url: `${BASE}/Cairn-0.1.9426-windows-x86_64-setup.exe`,
    },
    {
      name: 'Cairn-0.1.9507-windows-x86_64-setup.exe.sig',
      size: 440,
      updated_at: '2026-12-25T10:22:42Z',
      browser_download_url: `${BASE}/Cairn-0.1.9507-windows-x86_64-setup.exe.sig`,
    },
    {
      name: 'Cairn-0.1.9507-windows-x86_64-setup.exe',
      size: 146_062_332,
      updated_at: '2026-12-25T10:22:48Z',
      browser_download_url: `${BASE}/Cairn-0.1.9507-windows-x86_64-setup.exe`,
    },
    {
      name: 'Cairn-0.1.9508-windows-x86_64.zip',
      size: 147_000_000,
      updated_at: '2026-12-25T11:00:00Z',
      browser_download_url: `${BASE}/Cairn-0.1.9508-windows-x86_64.zip`,
    },
    {
      name: 'Cairn-0.1.7993-windows-x86_64.zip.sig',
      size: 440,
      updated_at: '2026-12-15T10:22:42Z',
      browser_download_url: `${BASE}/Cairn-0.1.7993-windows-x86_64.zip.sig`,
    },
    {
      name: 'Cairn-0.1.7993-windows-x86_64.zip',
      size: 146_062_332,
      updated_at: '2026-12-15T10:22:48Z',
      browser_download_url: `${BASE}/Cairn-0.1.7993-windows-x86_64.zip`,
    },
    {
      name: 'latest.json',
      size: 1626,
      updated_at: '2026-12-15T10:22:43Z',
      browser_download_url: `${BASE}/latest.json`,
    },
  ];

  const picked = selectPreviewPackages(assets);
  assert.equal(picked.length, 3);
  assert.equal(picked[2].file, 'Cairn-0.1.9507-windows-x86_64-setup.exe');
  assert.deepEqual(picked[0], {
    system: 'mac-arm64',
    label: 'macOS · Apple silicon',
    file: 'Cairn-0.1.7982-darwin-arm64.dmg',
    version: 'v0.1.7982',
    sizeMb: 139,
    url: `${BASE}/Cairn-0.1.7982-darwin-arm64.dmg`,
  });
  assert.deepEqual(picked[1], {
    system: 'mac-x64',
    label: 'macOS · Intel',
    file: 'Cairn-0.1.9803-darwin-x64.dmg',
    version: 'v0.1.9803',
    sizeMb: 93,
    url: `${BASE}/Cairn-0.1.9803-darwin-x64.dmg`,
  });

});

test('selectPreviewPackages omits Windows archives', () => {
  const picked = selectPreviewPackages([
    {
      name: 'Cairn-0.1.7993-windows-x86_64.zip',
      size: 140 * 1024 * 1024,
      browser_download_url: `${BASE}/Cairn-0.1.7993-windows-x86_64.zip`,
    },
    {
      name: 'Cairn-0.1.8100-windows-x86_64.zip',
      size: 150 * 1024 * 1024,
      browser_download_url: `${BASE}/Cairn-0.1.8100-windows-x86_64.zip`,
    },
  ]);
  assert.equal(picked.length, 3);
  assert.deepEqual(picked[0], FALLBACK_PACKAGES[0]);
  assert.deepEqual(picked[1], FALLBACK_PACKAGES[1]);
  assert.deepEqual(picked[2], FALLBACK_PACKAGES[2]);
});

test('fetchDesktopPackages handles HTTP 200 and falls back on HTTP 500 or network error', async () => {
  const ok = await fetchDesktopPackages({
    useCache: false,
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        assets: [
          {
            name: 'Cairn-0.1.8001-darwin-arm64.dmg',
            size: 140 * 1024 * 1024,
            browser_download_url: `${BASE}/Cairn-0.1.8001-darwin-arm64.dmg`,
          },
          {
            name: 'Cairn-0.1.8001-darwin-x64.dmg',
            size: 142 * 1024 * 1024,
            browser_download_url: `${BASE}/Cairn-0.1.8001-darwin-x64.dmg`,
          },
          {
            name: 'Cairn-0.1.8002-windows-x86_64-setup.exe',
            size: 141 * 1024 * 1024,
            browser_download_url: `${BASE}/Cairn-0.1.8002-windows-x86_64-setup.exe`,
          },
          {
            name: 'Cairn-0.1.8002-windows-x86_64.zip',
            size: 141 * 1024 * 1024,
            browser_download_url: `${BASE}/Cairn-0.1.8002-windows-x86_64.zip`,
          },
        ],
      }),
    }),
  });
  assert.equal(ok[0].file, 'Cairn-0.1.8001-darwin-arm64.dmg');
  assert.equal(ok[1].file, 'Cairn-0.1.8001-darwin-x64.dmg');
  assert.equal(ok[2].file, 'Cairn-0.1.8002-windows-x86_64-setup.exe');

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

test('renderPackagesHtml emits fallback links without download attr or linux links', () => {
  const html = renderPackagesHtml(FALLBACK_PACKAGES);
  assert.match(html, /^<div id="packages">.*<\/div>$/s);
  assert.ok(html.includes('data-system="mac-arm64"'));
  assert.ok(html.includes('data-system="mac-x64"'));
  assert.ok(html.includes('data-system="win-x64"'));
  assert.ok(html.includes('releases/tag/nsh-stable'));
  assert.ok(!html.includes('download='));
  assert.ok(html.includes('<small>stable</small>'));
  assert.ok(!html.includes('linux-x64'));
  assert.ok(!html.includes('.exe'));
});

test('selectChannelRelease resolves a single version per rolling release without mixing builds', () => {
  const canaryBase = `${siteConfig.githubRepoUrl}/releases/download/nsh-canary`;
  const release = selectChannelRelease(
    [
      {
        name: 'Cairn-0.1.9870-darwin-arm64.dmg',
        size: 90 * 1024 * 1024,
        browser_download_url: `${canaryBase}/Cairn-0.1.9870-darwin-arm64.dmg`,
      },
      {
        name: 'Cairn-0.1.9870-darwin-x64.dmg',
        size: 91 * 1024 * 1024,
        browser_download_url: `${canaryBase}/Cairn-0.1.9870-darwin-x64.dmg`,
      },
      {
        name: 'Cairn-0.1.9877-darwin-arm64.dmg',
        size: 92 * 1024 * 1024,
        browser_download_url: `${canaryBase}/Cairn-0.1.9877-darwin-arm64.dmg`,
      },
      {
        name: 'Cairn-0.1.9877-windows-x86_64-setup.exe',
        size: 140 * 1024 * 1024,
        browser_download_url: `${canaryBase}/Cairn-0.1.9877-windows-x86_64-setup.exe`,
      },
    ],
    'canary',
  );
  assert.equal(release.channel, 'canary');
  assert.equal(release.version, 'v0.1.9877');
  assert.equal(release.available, true);
  assert.equal(release.packages[0].file, 'Cairn-0.1.9877-darwin-arm64.dmg');
  assert.equal(release.packages[1].system, 'mac-x64');
  assert.equal(release.packages[1].available, false);
  assert.equal(release.packages[1].url, `${siteConfig.githubRepoUrl}/releases/tag/nsh-canary`);
  assert.equal(release.packages.length, 3);
  assert.equal(release.packages[2].file, 'Cairn-0.1.9877-windows-x86_64-setup.exe');
});

test('a newer Windows asset never hides the latest Mac build in either channel', () => {
  for (const channel of ['stable', 'canary']) {
    const assets = [
      { name: 'Cairn-0.1.9011-darwin-arm64.dmg' },
      { name: 'Cairn-0.1.9012-windows-x86_64-setup.exe' },
    ];
    const release = selectChannelRelease(assets, channel);
    assert.equal(release.version, 'v0.1.9011');
    assert.equal(release.packages[0].available, true);
    assert.equal(selectChannelRelease(assets.slice(1), channel).available, true);
    const win = release.packages.find((pkg) => pkg.system === 'win-x64');
    assert.equal(win?.version, 'v0.1.9012');
  }
});
