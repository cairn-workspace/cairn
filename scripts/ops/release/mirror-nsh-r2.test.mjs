import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildR2UploadPlan,
  mirrorNshReleaseToR2,
  normalizeMirrorBaseUrl,
} from './mirror-nsh-r2.mjs';

test('normalizeMirrorBaseUrl enforces https and strips trailing slash', () => {
  assert.equal(normalizeMirrorBaseUrl('https://dl.cairne.org/'), 'https://dl.cairne.org');
  assert.equal(normalizeMirrorBaseUrl('https://dl.cairne.org/sub/'), 'https://dl.cairne.org/sub');
  assert.throws(() => normalizeMirrorBaseUrl('http://dl.cairne.org'), /https/i);
  assert.throws(() => normalizeMirrorBaseUrl('not-a-url'), /invalid/i);
});

test('buildR2UploadPlan uploads archives and patches before signed latest.json and latest.json.sig', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-r2-plan-'));
  try {
    const releaseDir = join(dir, 'release');
    const manifestDir = join(dir, 'manifest');
    mkdirSync(releaseDir);
    mkdirSync(manifestDir);
    writeFileSync(join(releaseDir, 'Cairn-0.1.9-macos-aarch64.tar.gz'), 'archive');
    writeFileSync(join(releaseDir, 'Cairn-0.1.9-windows-x86_64.zip'), 'zip');
    writeFileSync(join(releaseDir, 'SHA256SUMS-darwin-arm64.txt'), 'sha');
    writeFileSync(join(manifestDir, 'delta.patch'), 'patch');
    writeFileSync(join(manifestDir, 'latest.json'), '{"version":"0.1.9"}');
    writeFileSync(join(manifestDir, 'latest.json.sig'), 'sig-bytes');

    const plan = buildR2UploadPlan({
      bucket: 'cairn-releases',
      tag: 'nsh-preview',
      releaseDir,
      manifestDir,
    });

    const keys = plan.map((entry) => entry.key);
    assert.equal(keys[keys.length - 2], 'nsh-preview/latest.json.sig');
    assert.equal(keys[keys.length - 1], 'nsh-preview/latest.json');
    assert.ok(keys.includes('nsh-preview/Cairn-0.1.9-macos-aarch64.tar.gz'));
    assert.ok(keys.includes('nsh-preview/delta.patch'));
    const latestEntry = plan[plan.length - 1];
    assert.match(latestEntry.cacheControl, /no-cache/);
    const archiveEntry = plan.find((e) => e.key.endsWith('.tar.gz'));
    assert.match(archiveEntry.cacheControl, /immutable/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildR2UploadPlan refuses mirroring when Ed25519 signature file latest.json.sig is missing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-r2-nosig-'));
  try {
    const releaseDir = join(dir, 'release');
    const manifestDir = join(dir, 'manifest');
    mkdirSync(releaseDir);
    mkdirSync(manifestDir);
    writeFileSync(join(manifestDir, 'latest.json'), '{"version":"0.1.9"}');

    assert.throws(
      () =>
        buildR2UploadPlan({
          bucket: 'cairn-releases',
          tag: 'nsh-preview',
          releaseDir,
          manifestDir,
        }),
      /latest\.json\.sig/i,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mirrorNshReleaseToR2 invokes uploader in planned order with endpoint and cache-control', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-r2-run-'));
  try {
    const releaseDir = join(dir, 'release');
    const manifestDir = join(dir, 'manifest');
    mkdirSync(releaseDir);
    mkdirSync(manifestDir);
    writeFileSync(join(releaseDir, 'Cairn-0.1.9-macos-aarch64.tar.gz'), 'archive');
    writeFileSync(join(manifestDir, 'latest.json'), '{"version":"0.1.9"}');
    writeFileSync(join(manifestDir, 'latest.json.sig'), 'sig');

    const calls = [];
    const result = await mirrorNshReleaseToR2(
      {
        bucket: 'cairn-releases',
        endpoint: 'https://account.r2.cloudflarestorage.com',
        tag: 'nsh-preview',
        releaseDir,
        manifestDir,
      },
      async (item) => {
        calls.push(item.key);
      },
    );

    assert.equal(result.uploadedCount, 3);
    assert.deepEqual(calls, [
      'nsh-preview/Cairn-0.1.9-macos-aarch64.tar.gz',
      'nsh-preview/latest.json.sig',
      'nsh-preview/latest.json',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
