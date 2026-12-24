import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkIosReleaseUpdate,
  compareAppVersions,
  iosUpdateSettingsSummary,
  parseLatestReleaseManifest,
  resolveAltStoreSourceUrl,
} from '../../apps/nsh/src/lib/ios-update.ts';

test('compares semver versions including optional v prefix', () => {
  assert.equal(compareAppVersions('0.1.9300', '0.1.9301'), -1);
  assert.equal(compareAppVersions('v0.1.9301', '0.1.9301'), 0);
  assert.equal(compareAppVersions('0.2.0', '0.1.9999'), 1);
  assert.equal(compareAppVersions('0.1.9300', 'invalid'), 0);
});

test('derives SideStore/AltStore source URL from updater manifest URL', () => {
  assert.equal(
    resolveAltStoreSourceUrl(
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
    ),
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/altstore-source.json',
  );
  assert.equal(
    resolveAltStoreSourceUrl(
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json',
    ),
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/altstore-source.json',
  );
});

test('parses latest.json manifest and reports update-available vs up-to-date for iOS Settings', async () => {
  const manifestUrl =
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json';
  const parsed = parseLatestReleaseManifest({
    version: '0.1.9310',
    notes: '### New\n- iOS update check',
    pub_date: '2026-12-24T09:00:00Z',
  });
  assert.equal(parsed?.version, '0.1.9310');

  const available = await checkIosReleaseUpdate({
    currentVersion: '0.1.9300',
    manifestUrl,
    fetchImpl: async () =>
      new Response(JSON.stringify({ version: '0.1.9310', notes: 'Faster reconnect' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(available.status, 'update-available');
  assert.equal(available.latestVersion, '0.1.9310');
  assert.equal(
    available.releasePageUrl,
    'https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview',
  );

  const summary = iosUpdateSettingsSummary(available);
  assert.equal(summary.hasUpdate, true);
  assert.equal(summary.tone, 'accent');
  assert.equal(summary.actionUrl, available.releasePageUrl);
  assert.match(summary.detail, /0\.1\.9310/);

  const current = await checkIosReleaseUpdate({
    currentVersion: '0.1.9310',
    manifestUrl,
    fetchImpl: async () =>
      new Response(JSON.stringify({ version: '0.1.9310' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
  });
  assert.equal(current.status, 'up-to-date');
  assert.equal(iosUpdateSettingsSummary(current).hasUpdate, false);

  const failed = await checkIosReleaseUpdate({
    currentVersion: '0.1.9300',
    manifestUrl,
    fetchImpl: async () => new Response('down', { status: 503 }),
  });
  assert.equal(failed.status, 'error');
  assert.equal(iosUpdateSettingsSummary(failed).tone, 'error');
});
