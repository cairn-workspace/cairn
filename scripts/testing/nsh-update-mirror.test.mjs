import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkUpdateWithFallback,
  fetchReleaseNotesForVersion,
  isSignatureVerificationError,
  resolveOrderedUpdaterSources,
} from '../../apps/nsh/src/lib/app-update.ts';

test('resolveOrderedUpdaterSources prefers mirror channel before GitHub Releases fallback', () => {
  const sources = resolveOrderedUpdaterSources({
    url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
    channels: {
      mirror: 'https://dl.cairne.org/nsh-preview/latest.json',
    },
  });
  assert.deepEqual(sources, [
    {
      id: 'mirror',
      channel: 'mirror',
      label: 'dl.cairne.org',
      url: 'https://dl.cairne.org/nsh-preview/latest.json',
    },
    {
      id: 'github',
      label: 'GitHub Releases',
      url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
    },
  ]);

  const githubOnly = resolveOrderedUpdaterSources({
    url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
  });
  assert.equal(githubOnly.length, 1);
  assert.equal(githubOnly[0].id, 'github');
});

test('checkUpdateWithFallback returns primary mirror result without hitting fallback when reachable', async () => {
  const sources = resolveOrderedUpdaterSources({
    url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
    channels: { mirror: 'https://dl.cairne.org/nsh-preview/latest.json' },
  });
  const tried = [];
  const res = await checkUpdateWithFallback(
    async (opts) => {
      tried.push(opts?.channel ?? 'default');
      return { version: '0.2.0', notes: 'from mirror', canInstall: true };
    },
    { sources, timeoutMs: 200 },
  );
  assert.deepEqual(tried, ['mirror']);
  assert.equal(res.source.id, 'mirror');
  assert.equal(res.update?.version, '0.2.0');
});

test('checkUpdateWithFallback automatically falls back to GitHub Releases when primary mirror is unreachable or times out', async () => {
  const sources = resolveOrderedUpdaterSources({
    url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
    channels: { mirror: 'https://dl.cairne.org/nsh-preview/latest.json' },
  });

  const networkTried = [];
  const networkRes = await checkUpdateWithFallback(
    async (opts) => {
      networkTried.push(opts?.channel ?? 'default');
      if (opts?.channel === 'mirror') {
        throw new Error('connect ETIMEDOUT dl.cairne.org');
      }
      return { version: '0.2.1', notes: 'from github', canInstall: true };
    },
    { sources, timeoutMs: 200 },
  );
  assert.deepEqual(networkTried, ['mirror', 'default']);
  assert.equal(networkRes.source.id, 'github');
  assert.equal(networkRes.update?.version, '0.2.1');

  const timeoutTried = [];
  const timeoutRes = await checkUpdateWithFallback(
    async (opts) => {
      timeoutTried.push(opts?.channel ?? 'default');
      if (opts?.channel === 'mirror') {
        return await new Promise(() => {});
      }
      return { version: '0.2.2', notes: 'fallback after timeout', canInstall: true };
    },
    { sources, timeoutMs: 40 },
  );
  assert.deepEqual(timeoutTried, ['mirror', 'default']);
  assert.equal(timeoutRes.source.id, 'github');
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

  const sources = resolveOrderedUpdaterSources({
    url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
    channels: { mirror: 'https://dl.cairne.org/nsh-preview/latest.json' },
  });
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
  assert.deepEqual(tried, ['mirror']);
});

test('fetchReleaseNotesForVersion tries mirror manifest first and falls back to GitHub manifest', async () => {
  const seen = [];
  const notes = await fetchReleaseNotesForVersion(
    [
      'https://dl.cairne.org/nsh-preview/latest.json',
      'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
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
    'https://dl.cairne.org/nsh-preview/latest.json',
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
  ]);
  assert.match(notes ?? '', /Fallback release notes/);
});
