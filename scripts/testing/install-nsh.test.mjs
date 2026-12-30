import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { downloadNshArchive, resolveNshTarget } from './install-nsh.mjs';

test('resolveNshTarget returns pinned v0.11.1 artifacts for supported platforms', () => {
  assert.deepEqual(resolveNshTarget('linux', 'x64'), {
    version: 'v0.11.1',
    archive: 'nsh-linux-x86_64.tar.gz',
    sha256: '2458511b198e31e2c561a5ca4ac34bc84d0f4bcf3359eff6980d3c23385087b5',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.11.1/nsh-linux-x86_64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('darwin', 'arm64'), {
    version: 'v0.11.1',
    archive: 'nsh-macos-arm64.tar.gz',
    sha256: 'd9256eac09a4ace10a65efadf1b0251a7bd8da655676c7fa828d42bcad7ecbbd',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.11.1/nsh-macos-arm64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('darwin', 'x64'), {
    version: 'v0.11.1',
    archive: 'nsh-macos-x86_64.tar.gz',
    sha256: 'e55aea7dc651340f83a15d0a3e35955ccd40bd8e31e25bb5a3bed71bae8aa607',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.11.1/nsh-macos-x86_64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('win32', 'x64'), {
    version: 'v0.11.1',
    archive: 'nsh-windows-x86_64.zip',
    sha256: '1fd76c6694523373cdcc0e7fdc9c9c18d3e8d4e8bd88e7c925d0a51134435be6',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.11.1/nsh-windows-x86_64.zip',
  });
});

test('resolveNshTarget rejects unsupported platform and arch pairs', () => {
  assert.throws(() => resolveNshTarget('win32', 'arm64'), /win32 arm64/);
  assert.throws(() => resolveNshTarget('linux', 'arm64'), /linux arm64/);
});

test('downloadNshArchive retries transient 403 and 429 responses and verifies sha256', async () => {
  const payload = Buffer.from('fake-nsh-archive');
  const sha256 = createHash('sha256').update(payload).digest('hex');
  const target = {
    version: 'v0.11.1',
    archive: 'nsh-linux-x86_64.tar.gz',
    sha256,
    url: 'https://github.com/longbridge/nsh/releases/download/v0.11.1/nsh-linux-x86_64.tar.gz',
  };
  const seenHeaders = [];
  const sleeps = [];
  let calls = 0;
  const fetchImpl = async (_url, init) => {
    calls += 1;
    seenHeaders.push(init?.headers ?? {});
    if (calls === 1) {
      return new Response('rate limited', { status: 403, headers: { 'retry-after': '2' } });
    }
    if (calls === 2) {
      return new Response('too many requests', { status: 429 });
    }
    return new Response(payload, { status: 200 });
  };
  const archive = await downloadNshArchive(target, {
    fetchImpl,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    env: { GITHUB_TOKEN: 'tok_test' },
    baseDelayMs: 100,
    maxAttempts: 4,
  });
  assert.deepEqual(archive, payload);
  assert.equal(calls, 3);
  assert.equal(seenHeaders[0].authorization, 'Bearer tok_test');
  assert.equal(seenHeaders[1].authorization, undefined);
  assert.equal(seenHeaders[0]['user-agent'], 'cairn-install-nsh');
  assert.deepEqual(sleeps, [2000, 200]);
});

test('downloadNshArchive does not retry non-retryable 404 errors and rejects sha256 mismatch', async () => {
  const target = resolveNshTarget('linux', 'x64');
  let calls = 0;
  await assert.rejects(
    () =>
      downloadNshArchive(target, {
        fetchImpl: async () => {
          calls += 1;
          return new Response('not found', { status: 404 });
        },
        sleep: async () => {},
        env: {},
      }),
    /answered 404/,
  );
  assert.equal(calls, 1);

  await assert.rejects(
    () =>
      downloadNshArchive(target, {
        fetchImpl: async () => new Response(Buffer.from('corrupt'), { status: 200 }),
        sleep: async () => {},
        env: {},
      }),
    /has sha256/,
  );
});
