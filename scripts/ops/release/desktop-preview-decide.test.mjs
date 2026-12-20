import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildPlatformManifest,
  buildUpdaterManifest,
  channelReleaseTag,
  computePreviewVersion,
  decideDesktopPreview,
  desktopBundleChanged,
  EXEC_MAX_BUFFER,
  extractPublishedSha,
  extractSignedVersion,
  fetchPlatformManifest,
  mergePlatformIntoManifest,
  mergeUpdaterManifest,
  selectGreenCandidate,
} from './desktop-preview-decide.mjs';

function makeSignedComment(version, file = 'Cairn.app.tar.gz') {
  return Buffer.from(
    [
      'untrusted comment: signature from tauri secret key',
      'RUR5/3LpkVZh0dummySignature',
      `trusted comment: timestamp:1797327270\tfile:${file}\tversion:${version}`,
      'dummyGlobalSignature==',
    ].join('\n'),
    'utf8',
  ).toString('base64');
}

test('channelReleaseTag parameterizes release channel cleanly', () => {
  assert.equal(channelReleaseTag('preview'), 'desktop-preview');
  assert.equal(channelReleaseTag('stable'), 'desktop-stable');
  assert.equal(channelReleaseTag(''), 'desktop-preview');
});

test('extractPublishedSha reads cairn_sha or notes commit line', () => {
  const sha = 'a'.repeat(40);
  assert.equal(extractPublishedSha({ cairn_sha: sha }), sha);
  assert.equal(extractPublishedSha({ notes: `Cairn preview build from main commit ${sha}` }), sha);
  assert.equal(extractPublishedSha(null), null);
});

test('computePreviewVersion produces monotonic semver strictly greater than 0.1.0', () => {
  const v1 = computePreviewVersion({ commitCount: 3100, channel: 'preview' });
  const v2 = computePreviewVersion({ commitCount: 3101, channel: 'preview' });
  assert.equal(v1, '0.1.3100');
  assert.equal(v2, '0.1.3101');
});

test('desktopBundleChanged skips when no bundle inputs changed', () => {
  const baseSha = '1'.repeat(40);
  const sha = '2'.repeat(40);
  const unchanged = desktopBundleChanged({
    baseSha,
    sha,
    git: () => '',
  });
  assert.equal(unchanged.changed, false);

  const changed = desktopBundleChanged({
    baseSha,
    sha,
    git: () => 'apps/tauri/src-tauri/src/updater.rs\n',
  });
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.files, ['apps/tauri/src-tauri/src/updater.rs']);
});

test('decideDesktopPreview requires green CI and bundle changes unless forced', () => {
  const sha = 'b'.repeat(40);
  const red = decideDesktopPreview({
    sha,
    currentPublishedSha: null,
    verdict: { action: 'hold', reason: 'ci failed' },
    changed: true,
  });
  assert.equal(red.release, false);

  const noChange = decideDesktopPreview({
    sha,
    currentPublishedSha: 'a'.repeat(40),
    verdict: { action: 'release' },
    changed: false,
  });
  assert.equal(noChange.release, false);

  const forced = decideDesktopPreview({
    sha,
    currentPublishedSha: sha,
    verdict: { action: 'release' },
    changed: false,
    force: true,
  });
  assert.equal(forced.release, true);

  const ok = decideDesktopPreview({
    sha,
    currentPublishedSha: 'a'.repeat(40),
    verdict: { action: 'release' },
    changed: true,
  });
  assert.equal(ok.release, true);
});

test('buildUpdaterManifest emits valid Tauri v2 latest.json structure', () => {
  const sha = 'c'.repeat(40);
  const manifest = buildUpdaterManifest({
    version: '0.1.3200',
    sha,
    channel: 'preview',
    pubDate: '2026-12-13T15:00:00Z',
    platforms: {
      'darwin-aarch64': {
        signature: 'SIGDATA',
        url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.3200_aarch64.app.tar.gz',
      },
    },
  });
  assert.equal(manifest.version, '0.1.3200');
  assert.equal(manifest.channel, 'preview');
  assert.equal(manifest.cairn_sha, sha);
  assert.equal(manifest.platforms['darwin-aarch64'].signature, 'SIGDATA');
});

test('EXEC_MAX_BUFFER accommodates large GitHub Actions API responses without ENOBUFS', () => {
  assert.ok(EXEC_MAX_BUFFER >= 16 * 1024 * 1024);
});

test('selectGreenCandidate passes sha and repo to release-gate evaluate', () => {
  const sha = 'd'.repeat(40);
  const repo = 'xiechimon/cairn';
  const picked = selectGreenCandidate({
    candidates: [sha],
    repo,
    fetchEvidence: () => ({
      run: {
        id: 12345,
        attempt: 1,
        latestAttempt: 1,
        status: 'completed',
        conclusion: 'success',
        head_sha: sha,
        repository: repo,
        event: 'merge_group',
        head_branch: 'gh-readonly-queue/main/pr-1-aaaa',
      },
      jobs: [{ name: 'check', conclusion: 'success' }],
    }),
  });
  assert.equal(picked.sha, sha);
  assert.equal(picked.verdict?.action, 'release');
});

test('extractSignedVersion reads version from base64 Tauri minisign trusted comment', () => {
  assert.equal(extractSignedVersion(makeSignedComment('0.1.7982')), '0.1.7982');
  assert.equal(
    extractSignedVersion(makeSignedComment('v0.1.7993', 'Cairn_0.1.7993_x64_en-US.msi')),
    '0.1.7993',
  );
  assert.equal(extractSignedVersion('not-valid-base64'), null);
  assert.equal(extractSignedVersion(''), null);
});

test('mergePlatformIntoManifest preserves compatible same-version darwin entries when adding windows-x86_64', () => {
  const existing = {
    version: '0.1.3201',
    notes: `Cairn preview build from main commit ${'1'.repeat(40)}`,
    pub_date: '2026-12-14T00:00:00Z',
    channel: 'preview',
    cairn_sha: '1'.repeat(40),
    platforms: {
      'darwin-aarch64': {
        signature: makeSignedComment('0.1.3201'),
        url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.3201_aarch64.app.tar.gz',
      },
      'darwin-x86_64': {
        signature: makeSignedComment('0.1.3201'),
        url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.3201_x64.app.tar.gz',
      },
    },
  };
  const sha = '2'.repeat(40);
  const merged = mergePlatformIntoManifest(existing, {
    version: '0.1.3201',
    sha,
    channel: 'preview',
    pubDate: '2026-12-15T01:00:00Z',
    platforms: {
      'windows-x86_64': {
        signature: makeSignedComment('0.1.3201', 'Cairn_0.1.3201_x64_en-US.msi'),
        url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.3201_x64_en-US.msi',
      },
    },
  });
  assert.equal(merged.version, '0.1.3201');
  assert.equal(merged.cairn_sha, sha);
  assert.ok(merged.platforms['darwin-aarch64']);
  assert.ok(merged.platforms['darwin-x86_64']);
  assert.ok(merged.platforms['windows-x86_64']);
});

test('mergePlatformIntoManifest drops version-mismatched platform entries and their platform_shas so latest.json only names platforms it serves', () => {
  const macSha = '1'.repeat(40);
  const winSha = '2'.repeat(40);
  const existing = {
    version: '0.1.7982',
    channel: 'preview',
    cairn_sha: macSha,
    platforms: {
      'darwin-aarch64': {
        signature: makeSignedComment('0.1.7982'),
        url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7982_aarch64.app.tar.gz',
      },
    },
  };
  const merged = mergePlatformIntoManifest(existing, {
    version: '0.1.7993',
    sha: winSha,
    channel: 'preview',
    pubDate: '2026-12-15T10:22:41Z',
    platforms: {
      'windows-x86_64': {
        signature: makeSignedComment('0.1.7993', 'Cairn_0.1.7993_x64_en-US.msi'),
        url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7993_x64_en-US.msi',
      },
    },
  });
  assert.equal(merged.version, '0.1.7993');
  assert.equal(merged.platforms['darwin-aarch64'], undefined);
  assert.ok(merged.platforms['windows-x86_64']);
  assert.equal(merged.platform_shas?.['darwin-aarch64'], undefined);
  assert.equal(merged.platform_shas?.['windows-x86_64'], winSha);
  assert.deepEqual(Object.keys(merged.platform_shas ?? {}), Object.keys(merged.platforms));
});

test('buildPlatformManifest emits an isolated per-target updater manifest', () => {
  const sha = '3'.repeat(40);
  const sig = makeSignedComment('0.1.7982');
  const perTarget = buildPlatformManifest({
    version: '0.1.7982',
    sha,
    channel: 'preview',
    pubDate: '2026-12-15T09:40:45Z',
    platformKey: 'darwin-aarch64',
    entry: {
      signature: sig,
      url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.7982_aarch64.app.tar.gz',
    },
  });
  assert.equal(perTarget.version, '0.1.7982');
  assert.deepEqual(Object.keys(perTarget.platforms), ['darwin-aarch64']);
  assert.equal(perTarget.platforms['darwin-aarch64'].signature, sig);
  assert.equal(perTarget.platform_shas?.['darwin-aarch64'], sha);
});

test('mergeUpdaterManifest preserves same-version windows-x86_64 when macOS updates darwin entries', () => {
  const existing = {
    version: '0.1.3202',
    channel: 'preview',
    cairn_sha: '2'.repeat(40),
    platforms: {
      'windows-x86_64': {
        signature: makeSignedComment('0.1.3202', 'Cairn_0.1.3202_x64_en-US.msi'),
        url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.3202_x64_en-US.msi',
      },
    },
  };
  const merged = mergeUpdaterManifest({
    existing,
    version: '0.1.3202',
    sha: '3'.repeat(40),
    channel: 'preview',
    pubDate: '2026-12-15T06:00:00Z',
    platforms: {
      'darwin-aarch64': {
        signature: makeSignedComment('0.1.3202'),
        url: 'https://github.com/xiechimon/cairn/releases/download/desktop-preview/Cairn_0.1.3202_aarch64.app.tar.gz',
      },
    },
  });
  assert.ok(merged.platforms['windows-x86_64']);
  assert.ok(merged.platforms['darwin-aarch64']);
});

test('desktopBundleChanged triggers on tauri-win-build.yml changes', () => {
  const changed = desktopBundleChanged({
    baseSha: '1'.repeat(40),
    sha: '2'.repeat(40),
    git: () => '.github/workflows/tauri-win-build.yml\n',
  });
  assert.equal(changed.changed, true);
});

test('extractPublishedSha isolates per-platform SHA so macOS publish does not block Windows', () => {
  const macSha = 'a'.repeat(40);
  const manifest = {
    version: '0.1.3200',
    cairn_sha: macSha,
    platforms: {
      'darwin-aarch64': { signature: 'SIG', url: 'https://example.com/a.tar.gz' },
    },
  };
  assert.equal(extractPublishedSha(manifest, 'darwin-aarch64'), macSha);
  assert.equal(extractPublishedSha(manifest, 'windows-x86_64'), null);
});

test('fetchPlatformManifest reads the per-target manifest, so a platform dropped from latest.json keeps its published sha', () => {
  const macSha = 'c'.repeat(40);
  const assets = {
    'latest-darwin-aarch64.json': {
      id: 11,
      body: {
        cairn_sha: macSha,
        platforms: { 'darwin-aarch64': {} },
        platform_shas: { 'darwin-aarch64': macSha },
      },
    },
    'latest.json': {
      id: 12,
      body: { cairn_sha: 'd'.repeat(40), platforms: { 'windows-x86_64': {} } },
    },
  };
  const gh = (args) => {
    if (args[1].includes('/releases/tags/')) {
      return JSON.stringify({
        assets: Object.entries(assets).map(([name, a]) => ({ name, id: a.id })),
      });
    }
    const id = Number(args[1].split('/').pop());
    return JSON.stringify(Object.values(assets).find((a) => a.id === id).body);
  };
  const manifest = fetchPlatformManifest({ repo: 'o/r', platform: 'darwin-aarch64', gh });
  assert.equal(extractPublishedSha(manifest, 'darwin-aarch64'), macSha);
  const legacy = fetchPlatformManifest({ repo: 'o/r', platform: 'linux-x86_64', gh });
  assert.equal(extractPublishedSha(legacy, 'linux-x86_64'), null);
});
