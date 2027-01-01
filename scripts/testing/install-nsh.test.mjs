import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { downloadNshArchive, resolveNshTarget } from './install-nsh.mjs';

test('resolveNshTarget returns pinned v0.12.0 artifacts for supported platforms', () => {
  assert.deepEqual(resolveNshTarget('linux', 'x64'), {
    version: 'v0.12.0',
    archive: 'nsh-linux-x86_64.tar.gz',
    sha256: '51bfac1ad4a0cda659142aa786fb90de2f141ef26c8c93571348c13a9a693cb0',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.12.0/nsh-linux-x86_64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('darwin', 'arm64'), {
    version: 'v0.12.0',
    archive: 'nsh-macos-arm64.tar.gz',
    sha256: '630bf19f5a5c056029a3d6d87053ba3432773b0d5abc936663c8932dd75ed5b2',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.12.0/nsh-macos-arm64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('darwin', 'x64'), {
    version: 'v0.12.0',
    archive: 'nsh-macos-x86_64.tar.gz',
    sha256: 'c916ac8ee3759f7e00db51b7b743e4acc367d6373632f37e61d9b019d578a10f',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.12.0/nsh-macos-x86_64.tar.gz',
  });
  assert.deepEqual(resolveNshTarget('win32', 'x64'), {
    version: 'v0.12.0',
    archive: 'nsh-windows-x86_64.zip',
    sha256: 'd2301b25c0356f74ff3fdbcf738a527f0eaec168ede43b5263639e7460073430',
    url: 'https://github.com/longbridge/nsh/releases/download/v0.12.0/nsh-windows-x86_64.zip',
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
    version: 'v0.12.0',
    archive: 'nsh-linux-x86_64.tar.gz',
    sha256,
    url: 'https://github.com/longbridge/nsh/releases/download/v0.12.0/nsh-linux-x86_64.tar.gz',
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

test('apps/nsh/.cargo/config.toml keeps external dev dependencies optimized for headless tests', () => {
  const cargoConfig = readFileSync(
    resolve(import.meta.dirname, '../../apps/nsh/.cargo/config.toml'),
    'utf8',
  );
  assert.match(cargoConfig, /\[profile\.dev\.package\."\*"\][\s\S]*?\nopt-level\s*=\s*[23]\b/);
});
