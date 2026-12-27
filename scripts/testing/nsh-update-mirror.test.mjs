import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  checkUpdateWithFallback,
  fetchReleaseNotesForVersion,
  isSignatureVerificationError,
  updaterSourcesOf,
} from '../../apps/nsh/src/lib/app-update.ts';
import { stampNshRelease } from '../release/nsh-stamp-release.mjs';

const FEEDS = {
  url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
  channels: {
    stable: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
    'stable-mirror': 'https://dl.cairne.org/nsh-stable/latest.json',
    canary: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json',
    'canary-mirror': 'https://dl.cairne.org/nsh-canary/latest.json',
  },
};

test('each channel reads only its own feed, the mirror before GitHub Releases', () => {
  for (const channel of ['stable', 'canary']) {
    assert.deepEqual(updaterSourcesOf(channel, FEEDS), [
      {
        id: `${channel}-mirror`,
        channel: `${channel}-mirror`,
        label: 'dl.cairne.org',
        url: `https://dl.cairne.org/nsh-${channel}/latest.json`,
      },
      {
        id: channel,
        channel,
        label: 'GitHub Releases',
        url: `https://github.com/cairn-workspace/cairn/releases/download/nsh-${channel}/latest.json`,
      },
    ]);
  }
});

test('the feeds in nsh.json are the ones a release is stamped with', () => {
  const config = JSON.parse(readFileSync(new URL('../../apps/nsh/nsh.json', import.meta.url)));
  const stamped = stampNshRelease(config, {
    version: '0.1.1',
    build: 1,
    repo: 'cairn-workspace/cairn',
    channel: 'stable',
  });
  assert.deepEqual(stamped.updater, config.updater);
});

test('checkUpdateWithFallback returns primary mirror result without hitting fallback when reachable', async () => {
  const sources = updaterSourcesOf('stable', FEEDS);
  const tried = [];
  const res = await checkUpdateWithFallback(
    async (opts) => {
      tried.push(opts?.channel ?? 'default');
      return { version: '0.2.0', notes: 'from mirror', canInstall: true };
    },
    { sources, timeoutMs: 200 },
  );
  assert.deepEqual(tried, ['stable-mirror']);
  assert.equal(res.source.id, 'stable-mirror');
  assert.equal(res.update?.version, '0.2.0');
});

test('checkUpdateWithFallback automatically falls back to GitHub Releases when primary mirror is unreachable or times out', async () => {
  const sources = updaterSourcesOf('stable', FEEDS);

  const networkTried = [];
  const networkRes = await checkUpdateWithFallback(
    async (opts) => {
      networkTried.push(opts?.channel ?? 'default');
      if (opts?.channel === 'stable-mirror') {
        throw new Error('connect ETIMEDOUT dl.cairne.org');
      }
      return { version: '0.2.1', notes: 'from github', canInstall: true };
    },
    { sources, timeoutMs: 200 },
  );
  assert.deepEqual(networkTried, ['stable-mirror', 'stable']);
  assert.equal(networkRes.source.id, 'stable');
  assert.equal(networkRes.update?.version, '0.2.1');

  const timeoutTried = [];
  const timeoutRes = await checkUpdateWithFallback(
    async (opts) => {
      timeoutTried.push(opts?.channel ?? 'default');
      if (opts?.channel === 'stable-mirror') {
        return await new Promise(() => {});
      }
      return { version: '0.2.2', notes: 'fallback after timeout', canInstall: true };
    },
    { sources, timeoutMs: 40 },
  );
  assert.deepEqual(timeoutTried, ['stable-mirror', 'stable']);
  assert.equal(timeoutRes.source.id, 'stable');
  assert.equal(timeoutRes.update?.version, '0.2.2');
});

test('checkUpdateWithFallback immediately rejects Ed25519 signature verification failures without falling back', async () => {
  assert.equal(
    isSignatureVerificationError(new Error('Ed25519 signature verification failed')),
    true,
  );
  assert.equal(isSignatureVerificationError(new Error('invalid manifest signature')), true);
  assert.equal(isSignatureVerificationError(new Error('sha256 mismatch for archive')), true);
  assert.equal(isSignatureVerificationError(new Error('connect ECONNREFUSED')), false);

  const sources = updaterSourcesOf('stable', FEEDS);
  const tried = [];
  await assert.rejects(
    () =>
      checkUpdateWithFallback(
        async (opts) => {
          tried.push(opts?.channel ?? 'default');
          throw new Error('Ed25519 signature verification failed for latest.json');
        },
        { sources, timeoutMs: 200 },
      ),
    /signature/i,
  );
  assert.deepEqual(tried, ['stable-mirror']);
});

test('fetchReleaseNotesForVersion tries mirror manifest first and falls back to GitHub manifest', async () => {
  const seen = [];
  const notes = await fetchReleaseNotesForVersion(
    [
      'https://dl.cairne.org/nsh-stable/latest.json',
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
    ],
    '0.2.0',
    async (url) => {
      const target = String(url);
      seen.push(target);
      if (target.includes('dl.cairne.org')) {
        throw new Error('network unreachable');
      }
      return new Response(
        JSON.stringify({
          version: '0.2.0',
          notes: '## English\n### Fixes\n- Fallback release notes (#6717)',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    },
  );
  assert.deepEqual(seen, [
    'https://dl.cairne.org/nsh-stable/latest.json',
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
  ]);
  assert.match(notes ?? '', /Fallback release notes/);
});
