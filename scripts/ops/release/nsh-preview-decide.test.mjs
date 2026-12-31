import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  collectCandidateEntries,
  DEFAULT_NSH_CHANNEL,
  extractLatestJsonUpdatedAt,
  fetchNshPublishedSha,
  fetchNshRelease,
  filterCandidatesByAge,
  isCandidateBehindPublished,
  isWithinReleaseCooldown,
  NSH_BUNDLE_PATHS,
  nshBundleChanged,
  nshChannelReleaseTag,
} from './nsh-preview-decide.mjs';

test('nsh release tag and bundle inputs follow the nsh updater release', () => {
  assert.equal(nshChannelReleaseTag('preview'), 'nsh-preview');
  assert.equal(nshChannelReleaseTag('stable'), 'nsh-stable');
  assert.ok(NSH_BUNDLE_PATHS.includes('apps/nsh/'));
  assert.ok(NSH_BUNDLE_PATHS.includes('scripts/testing/install-nsh.mjs'));
  assert.ok(NSH_BUNDLE_PATHS.includes('scripts/release/nsh-stamp-release.mjs'));
  assert.equal(NSH_BUNDLE_PATHS.includes('scripts/release/nsh-updater-manifest.mjs'), false);
});

test('fetchNshPublishedSha reads the commit the channel release was built from', () => {
  const sha = 'a'.repeat(40);
  const calls = [];
  const published = fetchNshPublishedSha({
    repo: 'cairn-workspace/cairn',
    channel: 'preview',
    gh: (args) => {
      calls.push(args);
      return JSON.stringify({
        tag_name: 'nsh-preview',
        target_commitish: 'main',
        body: `Ad-hoc signed native macOS preview build (0.1.9112, darwin-arm64, commit ${sha}).`,
      });
    },
  });
  assert.equal(published, sha);
  assert.equal(calls.length, 1);
  assert.ok(calls[0][1].endsWith('/releases/tags/nsh-preview'));
});

test('fetchNshPublishedSha returns null for a missing release or a body without a commit', () => {
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'preview',
      gh: () => {
        throw new Error('HTTP 404 Not Found');
      },
    }),
    null,
  );
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'preview',
      gh: () => JSON.stringify({ tag_name: 'nsh-preview', body: 'no commit here' }),
    }),
    null,
  );
});

test('nshBundleChanged detects changes and short-circuits identical sha', () => {
  const shaA = '1'.repeat(40);
  const shaB = '2'.repeat(40);
  assert.equal(nshBundleChanged({ baseSha: null, sha: shaB, git: () => '' }).changed, true);
  assert.equal(nshBundleChanged({ baseSha: shaB, sha: shaB, git: () => '' }).changed, false);
  assert.equal(
    nshBundleChanged({ baseSha: shaA, sha: shaB, git: () => 'apps/nsh/App.tsx\n' }).changed,
    true,
  );
  assert.equal(nshBundleChanged({ baseSha: shaA, sha: shaB, git: () => '' }).changed, false);
});

test('fetchNshPublishedSha reads 40-char target_commitish or /commits/<sha> when body uses bilingual release notes', () => {
  const shaA = 'b'.repeat(40);
  const shaB = 'c'.repeat(40);
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'preview',
      gh: () =>
        JSON.stringify({
          tag_name: 'nsh-preview',
          target_commitish: shaA,
          body: 'Cairn Preview (预览版) 0.1.9290\n\nFull history: https://github.com/cairn-workspace/cairn/commits/short',
        }),
    }),
    shaA,
  );
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'preview',
      gh: () =>
        JSON.stringify({
          tag_name: 'nsh-preview',
          target_commitish: 'main',
          body: `Cairn Preview 0.1.9290\n\nFull history: https://github.com/cairn-workspace/cairn/commits/${shaB}`,
        }),
    }),
    shaB,
  );
});

test('fetchNshPublishedSha prefers body /commits/<sha> over a stale 40-char target_commitish', () => {
  const staleSha = 'd'.repeat(40);
  const freshSha = 'e'.repeat(40);
  assert.equal(
    fetchNshPublishedSha({
      repo: 'cairn-workspace/cairn',
      channel: 'canary',
      gh: () =>
        JSON.stringify({
          tag_name: 'nsh-canary',
          target_commitish: staleSha,
          body: `# Cairn Canary 0.1.9544\n\nFull history: https://github.com/cairn-workspace/cairn/commits/${freshSha}\n`,
        }),
    }),
    freshSha,
  );
});

test('stable is the default channel and 24h soak filters recent commits while manual minAgeHours=0 keeps tip', () => {
  assert.equal(DEFAULT_NSH_CHANNEL, 'stable');
  assert.equal(nshChannelReleaseTag(), 'nsh-stable');
  const nowSec = 1_760_000_000;
  const fresh = '1'.repeat(40);
  const soaked = '2'.repeat(40);
  const older = '3'.repeat(40);
  const entries = [
    { sha: fresh, commitTimeSec: nowSec - 3600 },
    { sha: soaked, commitTimeSec: nowSec - 24 * 3600 },
    { sha: older, commitTimeSec: nowSec - 48 * 3600 },
  ];
  assert.deepEqual(filterCandidatesByAge({ entries, minAgeHours: 24, nowSec }), [soaked, older]);
  assert.deepEqual(filterCandidatesByAge({ entries, minAgeHours: 0, nowSec }), [
    fresh,
    soaked,
    older,
  ]);
});

test('isCandidateBehindPublished prevents daily stable run from regressing behind a manually published tip', () => {
  const published = 'a'.repeat(40);
  const older = 'b'.repeat(40);
  const newer = 'c'.repeat(40);
  assert.equal(
    isCandidateBehindPublished({
      candidateSha: older,
      currentPublishedSha: published,
      git: (args) => {
        assert.deepEqual(args, ['merge-base', '--is-ancestor', older, published]);
        return '';
      },
    }),
    true,
  );
  assert.equal(
    isCandidateBehindPublished({
      candidateSha: newer,
      currentPublishedSha: published,
      git: () => {
        throw new Error('exit status 1');
      },
    }),
    false,
  );
  assert.equal(
    isCandidateBehindPublished({
      candidateSha: published,
      currentPublishedSha: published,
      git: () => {
        throw new Error('should not invoke git for identical sha');
      },
    }),
    false,
  );
  assert.equal(
    isCandidateBehindPublished({
      candidateSha: older,
      currentPublishedSha: null,
      git: () => {
        throw new Error('should not invoke git without published sha');
      },
    }),
    false,
  );
});

test('nsh bundle excludes nested feature test files and models-accounts tests live under apps/nsh/test/models-accounts', () => {
  assert.ok(NSH_BUNDLE_PATHS.includes(':(exclude)apps/nsh/test/**/*.test.*'));
  const moved = [
    'AccountAdded.test.tsx',
    'AccountLoginVerifyError.test.tsx',
    'AccountQuotaLayoutMatrix.test.tsx',
    'AccountQuotaPoolVisibility.test.tsx',
    'AccountQuotaRefresh.test.tsx',
    'AddProviderV2.test.tsx',
    'AutoSwitch.test.tsx',
    'DoubaoTaskMarks.test.tsx',
    'EmptyModelCta.test.tsx',
  ];
  for (const name of moved) {
    assert.equal(existsSync(resolve('apps/nsh/test/models-accounts', name)), true, name);
    assert.equal(existsSync(resolve('apps/nsh', name)), false, name);
  }
});

test('isWithinReleaseCooldown skips bursts within window, expires at boundary, and respects force/0/invalid timestamps', () => {
  const nowMs = Date.parse('2026-12-30T03:30:00Z');
  const twentyMinAgo = '2026-12-30T03:10:00Z';
  const thirtyMinAgo = '2026-12-30T03:00:00Z';
  const fortyMinAgo = '2026-12-30T02:50:00Z';

  // Cooldown active (< 30m)
  assert.equal(
    isWithinReleaseCooldown({
      publishedAtIso: twentyMinAgo,
      minIntervalMinutes: 30,
      nowMs,
      force: false,
    }),
    true,
  );

  // Cooldown expired (>= 30m)
  assert.equal(
    isWithinReleaseCooldown({
      publishedAtIso: thirtyMinAgo,
      minIntervalMinutes: 30,
      nowMs,
      force: false,
    }),
    false,
  );
  assert.equal(
    isWithinReleaseCooldown({
      publishedAtIso: fortyMinAgo,
      minIntervalMinutes: 30,
      nowMs,
      force: false,
    }),
    false,
  );

  // force=true bypasses cooldown
  assert.equal(
    isWithinReleaseCooldown({
      publishedAtIso: twentyMinAgo,
      minIntervalMinutes: 30,
      nowMs,
      force: true,
    }),
    false,
  );

  // minIntervalMinutes=0 bypasses cooldown
  assert.equal(
    isWithinReleaseCooldown({
      publishedAtIso: twentyMinAgo,
      minIntervalMinutes: 0,
      nowMs,
      force: false,
    }),
    false,
  );

  // Missing or unparseable timestamp safely proceeds
  assert.equal(
    isWithinReleaseCooldown({
      publishedAtIso: null,
      minIntervalMinutes: 30,
      nowMs,
      force: false,
    }),
    false,
  );
  assert.equal(
    isWithinReleaseCooldown({
      publishedAtIso: 'not-a-timestamp',
      minIntervalMinutes: 30,
      nowMs,
      force: false,
    }),
    false,
  );

  // Future timestamp (clock skew) does not wedge releases
  assert.equal(
    isWithinReleaseCooldown({
      publishedAtIso: '2026-12-30T03:45:00Z',
      minIntervalMinutes: 30,
      nowMs,
      force: false,
    }),
    false,
  );
});

test('extractLatestJsonUpdatedAt reads only latest.json updated_at and safely returns null when missing or invalid', () => {
  const ts = '2026-12-30T03:10:00Z';
  assert.equal(
    extractLatestJsonUpdatedAt({
      published_at: '2026-12-20T00:00:00Z',
      assets: [
        { name: 'Cairn.dmg', updated_at: '2026-12-30T03:09:00Z' },
        { name: 'latest.json', updated_at: ts },
      ],
    }),
    ts,
  );
  assert.equal(
    extractLatestJsonUpdatedAt({
      published_at: ts,
      assets: [{ name: 'Cairn.dmg', updated_at: ts }],
    }),
    null,
  );
  assert.equal(
    extractLatestJsonUpdatedAt({
      assets: [{ name: 'latest.json', updated_at: 'invalid' }],
    }),
    null,
  );
  assert.equal(extractLatestJsonUpdatedAt(null), null);
  assert.equal(
    fetchNshRelease({
      repo: 'cairn-workspace/cairn',
      channel: 'canary',
      gh: () => '{not-valid-json',
    }),
    null,
  );
});

test('collectCandidateEntries uses --before cutoff so >200 commits/day never starves 24h soak', () => {
  const nowSec = 1_760_000_000;
  const tip = 'f'.repeat(40);
  const soaked = 'a'.repeat(40);
  let capturedArgs = null;
  const entries = collectCandidateEntries({
    tipSha: tip,
    minAgeHours: 24,
    nowSec,
    git: (args) => {
      capturedArgs = args;
      return `${soaked}:${nowSec - 25 * 3600}\n`;
    },
  });
  assert.deepEqual(capturedArgs, [
    'rev-list',
    '--first-parent',
    `--before=${nowSec - 24 * 3600}`,
    '-n',
    '50',
    '--format=%H:%ct',
    tip,
  ]);
  assert.deepEqual(entries, [{ sha: soaked, commitTimeSec: nowSec - 25 * 3600 }]);

  let unsoakedArgs = null;
  collectCandidateEntries({
    tipSha: tip,
    minAgeHours: 0,
    nowSec,
    git: (args) => {
      unsoakedArgs = args;
      return `${tip}:${nowSec - 60}\n`;
    },
  });
  assert.deepEqual(unsoakedArgs, [
    'rev-list',
    '--first-parent',
    '-n',
    '50',
    '--format=%H:%ct',
    tip,
  ]);
});
