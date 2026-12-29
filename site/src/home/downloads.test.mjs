import assert from 'node:assert/strict';
import test from 'node:test';
import { selectChannelRelease } from '../lib/desktop-releases.mjs';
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
  assert.equal(recovered.release.packages.some((p) => p.system === 'win-x64' && p.available), true);
});

test('formatTerminalCommands returns only macOS commands per channel', () => {
  const stable = formatTerminalCommands('stable');
  assert.equal(stable.mac, 'curl -fsSL https://cairne.org/install.sh | sh');
  assert.deepEqual(Object.keys(stable), ['mac']);

  const canary = formatTerminalCommands('canary');
  assert.equal(canary.mac, 'curl -fsSL https://cairne.org/install.sh | sh -s -- --channel canary');
  assert.deepEqual(Object.keys(canary), ['mac']);
});

test('buildPackagesMarkup renders Intel Stable-only switch on Canary and unavailable release page link', () => {
  const L = (en) => en;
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
  });
  assert.ok(canaryWithIntelMissing.includes('data-switch-channel="stable"'));
  assert.ok(canaryWithIntelMissing.includes('Switch to Stable'));
  assert.deepEqual([...canaryWithIntelMissing.matchAll(/href="#device-([^"]+)"/g)].map((m) => m[1]), [
    'mac-arm64', 'win-x64', 'mac-x64',
  ]);

  const errHtml = renderStatusHtml({
    status: 'error',
    meta: { labelEn: 'Canary', labelZh: 'Canary' },
    release: { releasePageUrl: 'https://github.com/cairn-workspace/cairn/releases/tag/nsh-canary' },
    L,
  });
  assert.ok(errHtml.includes('id="channel-retry"'));
  assert.ok(errHtml.includes('releases/tag/nsh-canary'));
});

test('a partial Stable release never sends a Windows visitor to a Mac installer', () => {
  const stable = selectChannelRelease(STABLE_ASSETS.filter(({ name }) => name.endsWith('.dmg')), 'stable');
  const ctrl = createDownloadController({ initialReleases: { stable } });
  assert.equal(ctrl.getPackage('stable', 'win-x64'), null);
  const html = buildPackagesMarkup({ release: stable, channel: 'stable', platform: 'win', detectedArch: 'x64' });
  assert.doesNotMatch(html, /class="package suggested"|\.exe/);
  assert.match(html, /Windows x64.*unavailable/i);
  assert.match(html, /releases\/tag\/nsh-stable/);
});

test('Windows starts on Canary and keeps an explicit Stable selection', async () => {
  const initialReleases = {
    canary: selectChannelRelease(CANARY_ASSETS, 'canary'),
    stable: selectChannelRelease(STABLE_ASSETS, 'stable'),
  };
  for (const platform of ['win', 'mac', '']) {
    const ctrl = createDownloadController({ platform, initialReleases, fetchImpl: async url => ({ ok: true, json: async () => ({ assets: url.includes('canary') ? CANARY_ASSETS : STABLE_ASSETS }) }) });
    assert.equal(ctrl.getState().channel, platform === 'win' ? 'canary' : 'stable');
    if (platform === 'win') {
      await ctrl.selectChannel('canary');
      assert.match(ctrl.getPackage('canary', 'win-x64').url, /nsh-canary.*setup\.exe$/);
      await ctrl.selectChannel('stable');
      assert.equal(ctrl.getState().channel, 'stable');
      assert.match(ctrl.getPackage('stable', 'win-x64').url, /nsh-stable.*setup\.exe$/);
    }
  }
});

test('Windows Canary has its own installer, versioned feedback and missing-build destination', () => {
  for (const complete of [true, false]) {
    const assets = CANARY_ASSETS.filter(({ name }) => complete || name.endsWith('.dmg'));
    const release = selectChannelRelease(assets, 'canary');
    const html = buildPackagesMarkup({ release, channel: 'canary', platform: 'win', detectedArch: 'x64' });
    assert.doesNotMatch(html, /nsh-stable/);
    if (complete) {
      assert.match(html, /class="package suggested" data-system="win-x64"/);
      assert.match(html, /issues\/new.*bug_report.md.*Canary.*0\.1\.9877/);
    } else {
      assert.match(html, /Windows x64.*unavailable.*releases\/tag\/nsh-canary/i);
      assert.doesNotMatch(html, /setup\.exe/);
    }
  }
});

test('the hero follows the channel for every desktop, including missing builds', async () => {
  const ctrl = createDownloadController({
    initialReleases: { stable: selectChannelRelease(STABLE_ASSETS), canary: selectChannelRelease(CANARY_ASSETS, 'canary') },
    fetchImpl: async url => ({ok:true,json:async()=>({assets:url.includes('canary')?CANARY_ASSETS:STABLE_ASSETS})}),
  });
  for (const channel of ['stable', 'canary', 'stable']) {
    await ctrl.selectChannel(channel);
    for (const id of ['mac-arm64', 'mac-x64', 'win-x64', 'win-arm64', '']) {
      const pkg = ctrl.selectedPackage(id);
      if (id && id !== 'win-arm64' && !(channel === 'canary' && id === 'mac-x64')) {
        assert.equal(pkg.channel, channel);
        assert.equal(pkg.system, id);
      } else assert.equal(pkg, null);
    }
  }
});

test('Windows comes first on Windows and notes belong to the dated installer', () => {
  for (const notesVersion of ['0.1.9803', '0.1.9802', '']) {
    const release = selectChannelRelease(STABLE_ASSETS.map(a=>({...a, updated_at:'2026-12-27T07:42:12Z'})), 'stable', '# Cairn Stable ' + notesVersion + '\n\nNew features');
    const html=buildPackagesMarkup({release,channel:'stable',platform:'win',detectedArch:'x64'});
    assert.ok(html.indexOf('data-system="win-x64"') < html.indexOf('data-system="mac-arm64"'));
    assert.match(html, /2026-12-27/);
    assert.equal(html.includes('本次更新'), notesVersion === '0.1.9803');
  }
});

test('returning to a loaded channel ignores an aborted request from the other channel', async () => {
  const ctrl = createDownloadController({
    fetchImpl: (url, { signal }) => url.includes('nsh-stable')
      ? Promise.resolve({ ok: true, json: async () => ({ assets: STABLE_ASSETS }) })
      : new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))),
  });
  await ctrl.selectChannel('stable');
  const loading = ctrl.selectChannel('canary');
  await ctrl.selectChannel('stable');
  await loading;
  assert.equal(ctrl.getState().status, 'ready');
  assert.equal(ctrl.getState().error, null);
});

test('a pruned Windows Canary build is never offered before a live lookup or after a failed refresh', async () => {
  const stale = CANARY_ASSETS.map(a=>({...a,name:a.name.replace(/0\.1\.\d+/, '0.1.10020'),browser_download_url:a.browser_download_url.replace(/0\.1\.\d+/, '0.1.10020')}));
  const live = CANARY_ASSETS.map(a=>({...a,name:a.name.replace(/0\.1\.\d+/, '0.1.10042'),browser_download_url:a.browser_download_url.replace(/0\.1\.\d+/, '0.1.10042')}));
  const ctrl = createDownloadController({
    platform: 'win',
    initialReleases: {canary: selectChannelRelease(stale,'canary')},
    fetchImpl: async (_, options) => {
      assert.equal(options.cache, 'no-store');
      return online ? {ok:true,json:async()=>({assets:live})} : {ok:false,status:403};
    },
  });
  let online = false;
  assert.equal(ctrl.selectedPackage('win-x64'), null);
  await ctrl.selectChannel('canary');
  assert.equal(ctrl.getState().status, 'error');
  assert.equal(ctrl.getState().release.available, false);
  online = true;
  await ctrl.retry();
  assert.match(ctrl.selectedPackage('win-x64').url, /0\.1\.10042-windows/);
  online = false;
  await ctrl.retry();
  assert.equal(ctrl.selectedPackage('win-x64'), null);
  assert.equal(ctrl.selectedPackage('mac-arm64'), null);
  assert.match(ctrl.getState().release.releasePageUrl,/nsh-canary$/);
});

test('a background update keeps ready downloads in place and still reports failures', () => {
  const state = {
    meta: { labelEn: 'Stable', labelZh: 'Stable' },
    L: (en) => en,
    release: selectChannelRelease(STABLE_ASSETS, 'stable'),
  };
  assert.equal(renderStatusHtml({ ...state, status: 'loading' }), '');
  assert.match(renderStatusHtml({ ...state, status: 'error' }), /channel-retry/);
  assert.match(
    renderStatusHtml({ ...state, status: 'loading', release: { available: false } }),
    /Checking latest Stable/,
  );
});

test('a missing build list keeps a visible path to the chosen release without a stale installer', () => {
  for (const channel of ['stable', 'canary']) {
    const release = selectChannelRelease([], channel);
    for (const platform of ['win', 'mac', '']) {
      const state = createDownloadController({platform: channel === 'canary' ? 'win' : 'mac'}).getState();
      const render = (status) => renderStatusHtml({ ...state, platform, release, status, L: (en) => en });
      const fail = render('error');
      assert.match(fail, /class="release-help"/);
      assert.ok(fail.includes('href="' + release.releasePageUrl + '"'));
      assert.ok(fail.includes(platform === 'win' ? '#device-win-x64' : '#device-mac-arm64'));
      assert.match(fail, /channel-retry/);
      assert.doesNotMatch(fail, / download=|\.exe|\.dmg/);
      assert.doesNotMatch(render('loading'), /channel-retry| download=/);
    }
  }
});
