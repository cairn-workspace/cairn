import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '@cairn/shared/managed-bin';
import { describe, expect, test } from 'vitest';
import {
  harnessLaunchEnv,
  reconcileDesiredHarnesses,
  verifyHarnessBinary,
} from '../src/backend/harness-reconcile.js';
import { testTempDir } from './test-temp-dir.js';

function writeFakeCli(dir: string, name: string, scriptBody: string): string {
  mkdirSync(dir, { recursive: true });
  const binPath = join(dir, name);
  writeFileSync(binPath, `#!/bin/sh\n${scriptBody}\n`, 'utf8');
  chmodSync(binPath, 0o755);
  return binPath;
}

describe('harness-reconcile edge cases & mutation coverage', () => {
  test('harnessLaunchEnv sets AGY_CLI_DISABLE_AUTO_UPDATE=true and other disable flags', () => {
    const env = harnessLaunchEnv({});
    expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe('1');
  });

  test('verifyHarnessBinary reports missing, checksum mismatch, probe fail, unparseable, version mismatch, and ok', async () => {
    const dir = testTempDir('harness-reconcile-');
    const missing = await verifyHarnessBinary(join(dir, 'nope'));
    expect(missing.ok).toBe(false);
    expect(missing.mismatchReason).toBe('binary_missing');

    const failBin = writeFakeCli(dir, 'fail-bin', 'exit 2');
    const probeFail = await verifyHarnessBinary(failBin);
    expect(probeFail.ok).toBe(false);
    expect(probeFail.mismatchReason).toContain('version_probe_failed');

    const unparseableBin = writeFakeCli(dir, 'unparseable-bin', 'echo "no-semver-here"');
    const unparseable = await verifyHarnessBinary(unparseableBin);
    expect(unparseable.ok).toBe(false);
    expect(unparseable.mismatchReason).toBe('version_unparseable');

    const okBin = writeFakeCli(dir, 'antigravity', 'echo "antigravity v1.5.30"');
    const sha = sha256File(okBin);

    const badSum = await verifyHarnessBinary(okBin, {
      expectedVersion: '1.5.30',
      expectedChecksum: '0'.repeat(64),
    });
    expect(badSum.ok).toBe(false);
    expect(badSum.mismatchReason).toContain('checksum_mismatch');

    const badVer = await verifyHarnessBinary(okBin, {
      expectedVersion: '1.5.31',
      expectedChecksum: sha,
    });
    expect(badVer.ok).toBe(false);
    expect(badVer.mismatchReason).toContain('version_mismatch');

    const good = await verifyHarnessBinary(okBin, {
      expectedVersion: '1.5.30',
      expectedChecksum: sha,
    });
    expect(good.ok).toBe(true);
    expect(good.verifiedVersion).toBe('1.5.30');
  });

  test('reconcileDesiredHarnesses skips undefined pins and reports install failures', async () => {
    const res = await reconcileDesiredHarnesses(
      { antigravity: undefined, devin: { version: '0.9.0' } },
      {
        resolveBinaryPath: () => null,
        installRuntime: async () => ({ ok: false, error: 'offline' }),
      },
    );
    expect(res.matched).toEqual([]);
    expect(res.repaired).toEqual([]);
    expect(res.failed).toEqual([{ runtime: 'devin', reason: 'offline' }]);
  });
});
