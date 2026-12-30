import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';

const SCRIPT = resolve(import.meta.dirname, '../../site/public/install.sh');

const SAMPLE_MANIFEST = JSON.stringify({
  id: 'dev.cairn.nsh',
  version: '0.1.9268',
  platforms: {
    'macos-aarch64': {
      url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/Cairn-0.1.9268-macos-aarch64.tar.gz',
      sha256: '8efd34543ef1d6cb0432204b5245771594d7653c3260b0b039be8e7e7dc532fb',
    },
    'macos-x86_64': {
      url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-stable/Cairn-0.1.9268-macos-x86_64.tar.gz',
      sha256: '2db5494d250e151acc5bbf50a0508f190e16f01d90684a62fc3bea2336d40332',
    },
  },
});

describe('site/public/install.sh', () => {
  it('passes sh -n syntax check', () => {
    const res = spawnSync('sh', ['-n', SCRIPT], { encoding: 'utf8' });
    assert.equal(res.status, 0, res.stderr);
  });

  it('resolves macos-aarch64 in dry-run mode without touching /Applications', () => {
    const res = spawnSync('sh', [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CAIRN_DRY_RUN: '1',
        CAIRN_OS_OVERRIDE: 'Darwin',
        CAIRN_ARCH_OVERRIDE: 'arm64',
        CAIRN_RELEASE_JSON: SAMPLE_MANIFEST,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /platform=macos-aarch64/);
    assert.match(res.stdout, /version=0\.1\.9268/);
    assert.match(res.stdout, /xattr -cr/);
    assert.match(res.stdout, /ad-hoc codesign/);
  });

  it('resolves macos-x86_64 in dry-run mode', () => {
    const res = spawnSync('sh', [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CAIRN_DRY_RUN: '1',
        CAIRN_OS_OVERRIDE: 'Darwin',
        CAIRN_ARCH_OVERRIDE: 'x86_64',
        CAIRN_RELEASE_JSON: SAMPLE_MANIFEST,
      },
    });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /platform=macos-x86_64/);
    assert.match(res.stdout, /Cairn-0\.1\.9268-macos-x86_64\.tar\.gz/);
  });

  it('supports --channel canary and rejects unknown channels without substituting stable', () => {
    const canaryManifest = JSON.stringify({
      id: 'dev.cairn.nsh',
      version: '0.1.9877',
      platforms: {
        'macos-aarch64': {
          url: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-canary/Cairn-0.1.9877-macos-aarch64.tar.gz',
          sha256: '8efd34543ef1d6cb0432204b5245771594d7653c3260b0b039be8e7e7dc532fb',
        },
      },
    });
    const ok = spawnSync('sh', [SCRIPT, '--channel', 'canary'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CAIRN_DRY_RUN: '1',
        CAIRN_OS_OVERRIDE: 'Darwin',
        CAIRN_ARCH_OVERRIDE: 'arm64',
        CAIRN_RELEASE_JSON: canaryManifest,
      },
    });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /channel=canary/);
    assert.match(ok.stdout, /releases\/download\/nsh-canary\/latest\.json/);

    const intelCanary = spawnSync('sh', [SCRIPT, '--channel', 'canary'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CAIRN_DRY_RUN: '1',
        CAIRN_OS_OVERRIDE: 'Darwin',
        CAIRN_ARCH_OVERRIDE: 'x86_64',
        CAIRN_RELEASE_JSON: canaryManifest,
      },
    });
    assert.equal(intelCanary.status, 1);
    assert.match(intelCanary.stderr, /Apple silicon only/);

    const bad = spawnSync('sh', [SCRIPT, '--channel', 'nightly'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CAIRN_DRY_RUN: '1',
        CAIRN_OS_OVERRIDE: 'Darwin',
        CAIRN_ARCH_OVERRIDE: 'arm64',
      },
    });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /unsupported channel/);
  });

  it('exits non-zero with Docker guidance on Linux', () => {
    const res = spawnSync('sh', [SCRIPT], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CAIRN_OS_OVERRIDE: 'Linux',
        CAIRN_ARCH_OVERRIDE: 'x86_64',
      },
    });
    assert.equal(res.status, 1);
    assert.match(res.stdout, /Docker/);
  });
});
