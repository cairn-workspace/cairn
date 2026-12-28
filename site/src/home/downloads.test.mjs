import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPackagesMarkup,
  createDownloadController,
  formatTerminalCommands,
  renderStatusHtml,
} from './downloads.js';

const STABLE_ASSETS = [
  {
    name: 'Cairn-0.1.9803-darwin-arm64.dmg',
    size: 95 * 1024 * 1024,
    browser_download_url:
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/Cairn-0.1.9803-darwin-arm64.dmg',
  },
  {
    name: 'Cairn-0.1.9803-darwin-x64.dmg',
    size: 93 * 1024 * 1024,
    browser_download_url:
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/Cairn-0.1.9803-darwin-x64.dmg',
  },
  {
    name: 'Cairn-0.1.9803-windows-x86_64-setup.exe',
    size: 138 * 1024 * 1024,
    browser_download_url:
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/Cairn-0.1.9803-windows-x86_64-setup.exe',
  },
];

const CANARY_ASSETS = [
  {
    name: 'Cairn-0.1.9870-darwin-arm64.dmg',
    size: 90 * 1024 * 1024,
    browser_download_url:
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/Cairn-0.1.9870-darwin-arm64.dmg',
  },
  {
    name: 'Cairn-0.1.9877-darwin-arm64.dmg',
    size: 92 * 1024 * 1024,
    browser_download_url:
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/Cairn-0.1.9877-darwin-arm64.dmg',
  },
  {
    name: 'Cairn-0.1.9877-windows-x86_64-setup.exe',
    size: 140 * 1024 * 1024,
    browser_download_url:
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/Cairn-0.1.9877-windows-x86_64-setup.exe',
  },
];

test('switching channels while a request is in flight ignores stale responses', async () => {
  let resolveCanary;
  const aborted = [];
  const fetchImpl = (url, opts) => {
    opts?.signal?.addEventListener('abort', () => aborted.push(url));
    if (url.includes('nsh-canary')) {
      return new Promise((resolve) => {
        resolveCanary = () =>
          resolve({
            ok: true,
            json: async () => ({ assets: CANARY_ASSETS }),
          });
      });
    }
    return Promise.resolve({
      ok: true,
      json: async () => ({ assets: STABLE_ASSETS }),
    });
  };

  const states = [];
  const ctrl = createDownloadController({
    fetchImpl,
    onChange: (state) => states.push({ channel: state.channel, status: state.status }),
  });

  const canaryPromise = ctrl.selectChannel('canary', { forceRefresh: true });
  assert.equal(ctrl.getState().channel, 'canary');
  assert.equal(ctrl.getState().status, 'loading');

  await ctrl.selectChannel('stable', { forceRefresh: true });
  assert.equal(ctrl.getState().channel, 'stable');
  assert.equal(ctrl.getState().status, 'ready');
  assert.equal(aborted.length, 1);

  resolveCanary();
  await canaryPromise;
  assert.equal(ctrl.getState().channel, 'stable');
  assert.equal(ctrl.getState().release.version, 'v0.1.9803');
  assert.ok(states.some((s) => s.channel === 'canary' && s.status === 'loading'));
});

test('failed Canary request surfaces retry and Canary release page without substituting Stable', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) return { ok: false, status: 503 };
    return { ok: true, json: async () => ({ assets: CANARY_ASSETS }) };
  };

  const ctrl = createDownloadController({ fetchImpl });
  await ctrl.selectChannel('canary', { forceRefresh: true });
  const failed = ctrl.getState();
  assert.equal(failed.channel, 'canary');
  assert.equal(failed.status, 'error');
  assert.match(failed.release.releasePageUrl, /releases\/tag\/nsh-canary$/);
  assert.equal(failed.release.available, false);
  for (const pkg of failed.release.packages) {
    assert.ok(!pkg.url.includes('nsh-stable'));
  }

  await ctrl.retry();
  const recovered = ctrl.getState();
  assert.equal(recovered.status, 'ready');
  assert.equal(recovered.release.version, 'v0.1.9877');
  assert.equal(recovered.release.packages.find((p) => p.system === 'mac-x64').available, false);
  assert.equal(recovered.release.packages.find((p) => p.system === 'mac-arm64').available, true);
  assert.equal(recovered.release.packages.find((p) => p.system === 'win-x64').available, true);
});

test('formatTerminalCommands returns separate macOS and Windows commands per channel', () => {
  const stable = formatTerminalCommands('stable');
  assert.equal(stable.mac, 'curl -fsSL https://cairne.org/install.sh | sh');
  assert.equal(stable.win, 'irm https://cairne.org/install.ps1 | iex');

  const canary = formatTerminalCommands('canary');
  assert.equal(canary.mac, 'curl -fsSL https://cairne.org/install.sh | sh -s -- --channel canary');
  assert.equal(canary.win, "$env:CAIRN_CHANNEL='canary'; irm https://cairne.org/install.ps1 | iex");
});

test('buildPackagesMarkup renders Intel Stable-only switch on Canary and unavailable release page link', () => {
  const L = (en) => en;
  const icons = { apple: '<svg/>', win: '<svg/>', download: '<svg/>' };
  const canaryEmpty = buildPackagesMarkup({
    release: {
      channel: 'canary',
      releasePageUrl: 'https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary',
      packages: [],
    },
    channel: 'canary',
    meta: { labelEn: 'Canary', labelZh: 'Canary' },
    platform: '',
    detectedArch: '',
    L,
    icons,
  });
  assert.ok(canaryEmpty.includes('releases/tag/nsh-canary'));
  assert.ok(!canaryEmpty.includes('nsh-stable'));

  const canaryWithIntelMissing = buildPackagesMarkup({
    release: {
      channel: 'canary',
      releasePageUrl: 'https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary',
      packages: [
        { system: 'mac-arm64', label: 'macOS · Apple silicon', file: 'Cairn-0.1.9877-darwin-arm64.dmg', version: 'v0.1.9877', sizeMb: 92, url: 'https://example.com/a.dmg', available: true },
        { system: 'mac-x64', label: 'macOS · Intel', file: null, version: 'v0.1.9877', sizeMb: null, url: 'https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary', available: false },
        { system: 'win-x64', label: 'Windows · x64', file: 'Cairn-0.1.9877-windows-x86_64-setup.exe', version: 'v0.1.9877', sizeMb: 140, url: 'https://example.com/w.exe', available: true },
      ],
    },
    channel: 'canary',
    meta: { labelEn: 'Canary', labelZh: 'Canary' },
    platform: 'mac',
    detectedArch: '',
    L,
    icons,
  });
  assert.ok(canaryWithIntelMissing.includes('data-switch-channel="stable"'));
  assert.ok(canaryWithIntelMissing.includes('Switch to Stable'));

  const errHtml = renderStatusHtml({
    status: 'error',
    meta: { labelEn: 'Canary', labelZh: 'Canary' },
    release: { releasePageUrl: 'https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary' },
    L,
  });
  assert.ok(errHtml.includes('id="channel-retry"'));
  assert.ok(errHtml.includes('releases/tag/nsh-canary'));
});
