import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildUpdaterManifest,
  channelReleaseTag,
  computePreviewVersion,
  decideDesktopPreview,
  desktopBundleChanged,
  EXEC_MAX_BUFFER,
  extractPublishedSha,
  selectGreenCandidate,
} from './desktop-preview-decide.mjs';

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
        event: 'push',
        head_branch: 'main',
      },
      jobs: [{ name: 'check', conclusion: 'success' }],
    }),
  });
  assert.equal(picked.sha, sha);
  assert.equal(picked.verdict?.action, 'release');
});
