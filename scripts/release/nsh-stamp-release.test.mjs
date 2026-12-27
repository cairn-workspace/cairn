import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  nshUpdaterManifestUrl,
  nshUpdaterMirrorManifestUrl,
  stampNshRelease,
} from './nsh-stamp-release.mjs';

const BASE = {
  name: 'Cairn',
  id: 'dev.cairn.nsh',
  version: '0.1.0',
  build: 1,
  updater: { publicKey: 'PUB' },
};

test('stamps the release version, build and channel manifest url, keeping the public key', () => {
  const next = stampNshRelease(BASE, {
    version: '0.1.9112',
    build: '9112',
    repo: 'cairn-workspace/cairn',
    channel: 'preview',
  });
  assert.equal(next.version, '0.1.9112');
  assert.equal(next.build, 9112);
  assert.equal(next.updater.publicKey, 'PUB');
  assert.equal(
    next.updater.url,
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview/latest.json',
  );
  assert.equal(BASE.version, '0.1.0');
  assert.equal(BASE.updater.url, undefined);
});

test('rejects a non-semver version, a non-positive build and a channel or repo that is not a slug', () => {
  assert.throws(() =>
    stampNshRelease(BASE, { version: '0.1', build: '1', repo: 'o/r', channel: 'preview' }),
  );
  assert.throws(() =>
    stampNshRelease(BASE, { version: '0.1.1', build: '0', repo: 'o/r', channel: 'preview' }),
  );
  assert.throws(() => nshUpdaterManifestUrl({ repo: 'o/r', channel: '../evil' }));
  assert.throws(() => nshUpdaterManifestUrl({ repo: 'o/r', channel: 'preview/../x' }));
  assert.throws(() => nshUpdaterManifestUrl({ repo: 'not-a-repo', channel: 'preview' }));
});

test('resolves its own script path with fileURLToPath so Windows drive letters work', () => {
  const source = readFileSync(
    fileURLToPath(new URL('./nsh-stamp-release.mjs', import.meta.url)),
    'utf8',
  );
  assert.match(source, /fileURLToPath\(import\.meta\.url\)/);
  assert.doesNotMatch(source, /new URL\(import\.meta\.url\)\.pathname/);
});

test('stamps the Cloudflare R2 mirror channel URL alongside GitHub Releases while preserving publicKey', () => {
  const next = stampNshRelease(BASE, {
    version: '0.1.9112',
    build: '9112',
    repo: 'cairn-workspace/cairn',
    channel: 'canary',
    mirrorBaseUrl: 'https://dl.cairne.org/',
  });
  assert.equal(next.updater.channels.mirror, 'https://dl.cairne.org/nsh-canary/latest.json');
  assert.equal(
    next.updater.channels.stable,
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/latest.json',
  );
  assert.equal(
    next.updater.channels['stable-mirror'],
    'https://dl.cairne.org/nsh-stable/latest.json',
  );
  assert.equal(
    next.updater.channels.canary,
    'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/latest.json',
  );
  assert.equal(
    next.updater.channels['canary-mirror'],
    'https://dl.cairne.org/nsh-canary/latest.json',
  );
  assert.equal(next.updater.publicKey, 'PUB');
  assert.throws(() =>
    nshUpdaterMirrorManifestUrl({ mirrorBaseUrl: 'http://dl.cairne.org', channel: 'preview' }),
  );
});
