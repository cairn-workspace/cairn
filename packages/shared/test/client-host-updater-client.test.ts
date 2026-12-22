import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { createNshUpdaterClient } from '../src/node/client-host/updater-client.js';
import {
  buildNshUpdaterManifest,
  generateEd25519KeyPair,
} from '../src/node/client-host/updater-publisher.js';

describe('nsh updater client and trial-boot rollback (#6064)', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupFixture() {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-nsh-updater-'));
    dirs.push(dir);
    const keys = generateEd25519KeyPair();
    const pkgPath = join(dir, 'Cairn-0.2.0-darwin-arm64.nshpkg');
    const pkgBytes = Buffer.from('signed-nsh-bundle-v0.2.0');
    writeFileSync(pkgPath, pkgBytes);
    const manifest = buildNshUpdaterManifest({
      channel: 'preview',
      version: '0.2.0',
      baseUrl: 'https://releases.example.test/nsh-preview',
      keyId: 'nsh-2026-q4',
      privateKeyPem: keys.privateKeyPem,
      trialRollback: { maxBootFailures: 2 },
      platforms: {
        'darwin-arm64': { fullFilePath: pkgPath },
      },
    });
    return { dir, keys, pkgBytes, manifest };
  }

  test('checks feed, verifies signature, stages update, and confirms healthy trial boot', async () => {
    const { dir, keys, pkgBytes, manifest } = setupFixture();
    const client = createNshUpdaterClient({
      stateFile: join(dir, 'nsh-updater-state.json'),
      updatesDir: join(dir, 'updates'),
      currentVersion: '0.1.0',
      channel: 'preview',
      platform: 'darwin-arm64',
      baseUrl: 'https://releases.example.test/nsh-preview',
      publicKeyPem: keys.publicKeyPem,
      fetchImpl: async () =>
        new Response(JSON.stringify(manifest), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    });

    const checked = await client.checkForUpdate();
    expect(checked.ok).toBe(true);
    expect(checked.available).toBe(true);

    const staged = client.stageUpdate({ manifest, artifactBytes: pkgBytes });
    expect(staged.ok).toBe(true);
    if (!staged.ok) return;
    expect(existsSync(staged.artifactPath)).toBe(true);
    expect(staged.state.status).toBe('staged');
    expect(staged.state.trialVersion).toBe('0.2.0');

    const firstBoot = client.recordBootAttempt();
    expect(firstBoot.rolledBack).toBe(false);
    expect(firstBoot.state.status).toBe('trial');
    expect(firstBoot.state.bootFailures).toBe(1);

    const confirmed = client.confirmTrialBoot();
    expect(confirmed.status).toBe('confirmed');
    expect(confirmed.activeVersion).toBe('0.2.0');
    expect(confirmed.trialVersion).toBeNull();
    expect(confirmed.bootFailures).toBe(0);
  });

  test('rejects tampered bytes and automatically rolls back after maxBootFailures', () => {
    const { dir, keys, pkgBytes, manifest } = setupFixture();
    const stateFile = join(dir, 'nsh-updater-state.json');
    const client = createNshUpdaterClient({
      stateFile,
      updatesDir: join(dir, 'updates'),
      currentVersion: '0.1.0',
      channel: 'preview',
      platform: 'darwin-arm64',
      publicKeyPem: keys.publicKeyPem,
    });

    const badStage = client.stageUpdate({
      manifest,
      artifactBytes: Buffer.from('tampered-bytes'),
    });
    expect(badStage.ok).toBe(false);
    if (!badStage.ok) expect(badStage.reason).toBe('sha256-mismatch');
    expect(client.getState().status).toBe('idle');

    const goodStage = client.stageUpdate({ manifest, artifactBytes: pkgBytes });
    expect(goodStage.ok).toBe(true);

    const boot1 = client.recordBootAttempt();
    expect(boot1.rolledBack).toBe(false);
    expect(boot1.state.bootFailures).toBe(1);

    const boot2 = client.recordBootAttempt();
    expect(boot2.rolledBack).toBe(true);
    expect(boot2.state.status).toBe('rolled-back');
    expect(boot2.state.activeVersion).toBe('0.1.0');
    expect(boot2.state.trialVersion).toBeNull();

    const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(persisted.status).toBe('rolled-back');
    expect(persisted.activeVersion).toBe('0.1.0');
  });

  test('supports explicit rollback from staged or confirmed update', () => {
    const { dir, keys, pkgBytes, manifest } = setupFixture();
    const client = createNshUpdaterClient({
      stateFile: join(dir, 'nsh-updater-state.json'),
      updatesDir: join(dir, 'updates'),
      currentVersion: '0.1.0',
      channel: 'preview',
      platform: 'darwin-arm64',
      publicKeyPem: keys.publicKeyPem,
    });

    expect(client.stageUpdate({ manifest, artifactBytes: pkgBytes }).ok).toBe(true);
    client.confirmTrialBoot();
    expect(client.getState().activeVersion).toBe('0.2.0');

    const rolled = client.rollbackUpdate('health check failed');
    expect(rolled.status).toBe('rolled-back');
    expect(rolled.activeVersion).toBe('0.1.0');
    expect(rolled.lastError).toBe('health check failed');
  });
});
