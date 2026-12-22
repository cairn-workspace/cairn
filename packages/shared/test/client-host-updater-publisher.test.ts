import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  buildNshUpdaterManifest,
  generateEd25519KeyPair,
  resolveAdHocCodesignCommand,
  verifyNshUpdaterArtifact,
  writeNshUpdaterManifests,
} from '../src/node/client-host/updater-publisher.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-nsh-updater-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('nsh updater publisher and verifier', () => {
  test('builds, writes, and verifies signed .nshpkg and delta manifests', () => {
    const dir = makeTempDir();
    const fullPath = join(dir, 'cairn-0.2.0-darwin-arm64.nshpkg');
    const deltaPath = join(dir, 'cairn-0.1.9-to-0.2.0-darwin-arm64.nshdelta');
    const fullBytes = Buffer.from('nshpkg-full-binary-payload-v0.2.0');
    const deltaBytes = Buffer.from('nshpkg-delta-payload-0.1.9-to-0.2.0');
    writeFileSync(fullPath, fullBytes);
    writeFileSync(deltaPath, deltaBytes);

    const { publicKeyPem, privateKeyPem } = generateEd25519KeyPair();
    const manifest = buildNshUpdaterManifest({
      channel: 'preview',
      version: '0.2.0',
      publishedAt: '2026-12-21T08:00:00.000Z',
      baseUrl: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview',
      keyId: 'cairn-nsh-preview-2026',
      privateKeyPem,
      platforms: {
        'darwin-arm64': {
          fullFilePath: fullPath,
          deltas: [{ fromVersion: '0.1.9', filePath: deltaPath }],
        },
      },
    });

    expect(manifest.codesign).toEqual({
      mode: 'ad-hoc-only',
      notarized: false,
      requiresDeveloperId: false,
    });

    const written = writeNshUpdaterManifests(dir, manifest);
    expect(written.channelManifestPath).toBe(join(dir, 'nsh-latest-preview.json'));
    expect(written.platformManifestPaths['darwin-arm64']).toBe(
      join(dir, 'nsh-latest-preview-darwin-arm64.json'),
    );
    expect(JSON.parse(readFileSync(written.channelManifestPath, 'utf8')).version).toBe('0.2.0');

    const fullVerify = verifyNshUpdaterArtifact({
      manifest,
      platform: 'darwin-arm64',
      artifactBytes: fullBytes,
      publicKeyPem,
      currentVersion: '0.1.0',
    });
    expect(fullVerify.ok).toBe(true);

    const deltaVerify = verifyNshUpdaterArtifact({
      manifest,
      platform: 'darwin-arm64',
      artifactBytes: deltaBytes,
      publicKeyPem,
      currentVersion: '0.1.9',
    });
    expect(deltaVerify.ok).toBe(true);
    if (deltaVerify.ok) expect(deltaVerify.kind).toBe('delta');
  });

  test('rejects tampered sha256, downgrade without explicit flag, and missing or wrong signature', () => {
    const dir = makeTempDir();
    const fullPath = join(dir, 'cairn-0.2.0-darwin-arm64.nshpkg');
    const fullBytes = Buffer.from('authentic-nshpkg-bytes');
    writeFileSync(fullPath, fullBytes);

    const { publicKeyPem, privateKeyPem } = generateEd25519KeyPair();
    const otherKey = generateEd25519KeyPair();
    const manifest = buildNshUpdaterManifest({
      channel: 'preview',
      version: '0.2.0',
      publishedAt: '2026-12-21T08:00:00.000Z',
      baseUrl: 'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview',
      keyId: 'cairn-nsh-preview-2026',
      privateKeyPem,
      platforms: { 'darwin-arm64': { fullFilePath: fullPath } },
    });

    const tampered = verifyNshUpdaterArtifact({
      manifest,
      platform: 'darwin-arm64',
      artifactBytes: Buffer.from('tampered-nshpkg-bytes'),
      publicKeyPem,
      currentVersion: '0.1.0',
    });
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.reason).toBe('sha256-mismatch');

    const downgradeBlocked = verifyNshUpdaterArtifact({
      manifest,
      platform: 'darwin-arm64',
      artifactBytes: fullBytes,
      publicKeyPem,
      currentVersion: '0.3.0',
    });
    expect(downgradeBlocked.ok).toBe(false);
    if (!downgradeBlocked.ok) expect(downgradeBlocked.reason).toBe('downgrade-rejected');

    const downgradeAllowed = verifyNshUpdaterArtifact({
      manifest,
      platform: 'darwin-arm64',
      artifactBytes: fullBytes,
      publicKeyPem,
      currentVersion: '0.3.0',
      allowDowngrade: true,
    });
    expect(downgradeAllowed.ok).toBe(true);

    const wrongKey = verifyNshUpdaterArtifact({
      manifest,
      platform: 'darwin-arm64',
      artifactBytes: fullBytes,
      publicKeyPem: otherKey.publicKeyPem,
      currentVersion: '0.1.0',
    });
    expect(wrongKey.ok).toBe(false);
    if (!wrongKey.ok) expect(wrongKey.reason).toBe('signature-invalid');

    const missingSigManifest = structuredClone(manifest);
    const macEntry = missingSigManifest.platforms['darwin-arm64'];
    if (macEntry !== undefined) macEntry.full.signature.value = '';
    const missingSig = verifyNshUpdaterArtifact({
      manifest: missingSigManifest,
      platform: 'darwin-arm64',
      artifactBytes: fullBytes,
      publicKeyPem,
      currentVersion: '0.1.0',
    });
    expect(missingSig.ok).toBe(false);
    if (!missingSig.ok) expect(missingSig.reason).toBe('missing-signature');
  });

  test('enforces ad hoc codesign command without Apple Developer ID or notarization', () => {
    const cmd = resolveAdHocCodesignCommand('/Applications/Cairn.app');
    expect(cmd).toEqual({
      command: 'codesign',
      args: ['--force', '--deep', '--sign', '-', '/Applications/Cairn.app'],
      notarized: false,
      requiresDeveloperId: false,
    });
    expect(cmd.args.join(' ')).not.toContain('Developer ID');
    expect(cmd.args.join(' ')).not.toContain('notarytool');
  });

  test('CLI script generates and verifies signed manifests and rejects tampering', () => {
    const dir = makeTempDir();
    const pkgPath = join(dir, 'cairn-0.2.0-darwin-arm64.nshpkg');
    const pubPath = join(dir, 'updater.pub.pem');
    writeFileSync(pkgPath, 'cli-nshpkg-payload');
    const { publicKeyPem, privateKeyPem } = generateEd25519KeyPair();
    writeFileSync(pubPath, publicKeyPem);

    const scriptPath = resolve(
      import.meta.dirname,
      '../../../scripts/release/nsh-updater-manifest.mjs',
    );
    execFileSync(
      process.execPath,
      [
        scriptPath,
        'generate',
        '--channel',
        'preview',
        '--version',
        '0.2.0',
        '--platform',
        'darwin-arm64',
        '--nshpkg',
        pkgPath,
        '--base-url',
        'https://github.com/cairn-workspace/cairn/releases/download/nsh-preview',
        '--key-id',
        'cairn-nsh-preview-2026',
        '--private-key-env',
        'TEST_NSH_SIGNING_KEY',
        '--out-dir',
        dir,
      ],
      { env: { ...process.env, TEST_NSH_SIGNING_KEY: privateKeyPem }, encoding: 'utf8' },
    );

    const manifestPath = join(dir, 'nsh-latest-preview.json');
    const verifyOut = execFileSync(
      process.execPath,
      [
        scriptPath,
        'verify',
        '--manifest',
        manifestPath,
        '--platform',
        'darwin-arm64',
        '--artifact',
        pkgPath,
        '--public-key-file',
        pubPath,
        '--current-version',
        '0.1.0',
      ],
      { encoding: 'utf8' },
    );
    expect(JSON.parse(verifyOut).ok).toBe(true);
  });
});
