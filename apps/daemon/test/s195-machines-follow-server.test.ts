import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { sha256File } from '@cairn/shared/managed-bin';
import { describe, expect, test } from 'vitest';
import {
  applyVerifiedHarnessMetadata,
  harnessLaunchEnv,
  parseVersionOutput,
  RUNNER_AUTO_UPDATE_DISABLE_ENV,
  reconcileDesiredHarnesses,
  verifyHarnessBinary,
} from '../src/backend/harness-reconcile.js';
import { createRuntimeEnvResolver } from '../src/engine/oar-runtime-env.js';
import { testTempDir } from './test-temp-dir.js';

function writeFakeBinary(dir: string, name: string, version: string, extraComment = ''): string {
  mkdirSync(dir, { recursive: true });
  const binPath = join(dir, name);
  writeFileSync(
    binPath,
    `#!/bin/sh\n# ${extraComment}\nif [ "$1" = "--version" ]; then echo "${name} v${version}"; exit 0; fi\nexit 0\n`,
    'utf8',
  );
  chmodSync(binPath, 0o755);
  return binPath;
}

describe('s195: runner follows server desired harness versions', () => {
  test('enforces OAR auto-update disable switches on harness launch & worker env', async () => {
    const launch = harnessLaunchEnv({});
    expect(launch.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
    expect(launch.OPENCODE_DISABLE_AUTOUPDATE).toBe('1');
    expect(launch.DISABLE_AUTOUPDATER).toBe('1');
    expect(launch.PI_SKIP_VERSION_CHECK).toBe('1');
    expect(RUNNER_AUTO_UPDATE_DISABLE_ENV.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');

    const home = testTempDir('s195-env-');
    const resolver = createRuntimeEnvResolver({
      home,
      fetchCredential: async () => ({ env: {} }),
    });
    for (const runtime of ['antigravity', 'opencode', 'claude', 'devin'] as const) {
      const env = await resolver({
        runtime,
        accountId: undefined,
        sessionId: 'sess-1',
        runEpoch: 1,
      });
      expect(env.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true');
      expect(env.OPENCODE_DISABLE_AUTOUPDATE).toBe('1');
      expect(env.DISABLE_AUTOUPDATER).toBe('1');
      expect(env.PI_SKIP_VERSION_CHECK).toBe('1');
    }
  });

  test('verifies binary --version and sha256 checksum, catching version or byte tampering', async () => {
    const dir = testTempDir('s195-verify-');
    const binPath = writeFakeBinary(dir, 'antigravity', '1.5.30');
    const expectedChecksum = sha256File(binPath);

    expect(parseVersionOutput('antigravity v1.5.30 (build 42)')).toBe('1.5.30');

    const okRes = await verifyHarnessBinary(binPath, {
      expectedVersion: '1.5.30',
      expectedChecksum,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.verifiedVersion).toBe('1.5.30');
    expect(okRes.binSha256).toBe(expectedChecksum.toLowerCase());

    const wrongVer = await verifyHarnessBinary(binPath, {
      expectedVersion: '1.5.31',
      expectedChecksum,
    });
    expect(wrongVer.ok).toBe(false);
    expect(wrongVer.mismatchReason).toContain('version_mismatch');

    writeFakeBinary(dir, 'antigravity', '1.5.30', 'tampered');
    const wrongSum = await verifyHarnessBinary(binPath, {
      expectedVersion: '1.5.30',
      expectedChecksum,
    });
    expect(wrongSum.ok).toBe(false);
    expect(wrongSum.mismatchReason).toContain('checksum_mismatch');
  });

  test('reconciles pinned versions, detects manual binary swap, and repairs automatically', async () => {
    const dir = testTempDir('s195-reconcile-');
    const binDir = join(dir, 'bin');
    const canonicalBin = writeFakeBinary(join(dir, 'canonical'), 'antigravity', '1.5.30');
    const pinnedChecksum = sha256File(canonicalBin);

    const targetBin = join(binDir, 'antigravity');
    let installCalls = 0;

    const first = await reconcileDesiredHarnesses(
      { antigravity: { version: '1.5.30', checksum: pinnedChecksum } },
      {
        resolveBinaryPath: (rt) => (rt === 'antigravity' ? targetBin : null),
        installRuntime: async () => {
          installCalls += 1;
          writeFakeBinary(binDir, 'antigravity', '1.5.30');
          return { ok: true };
        },
      },
    );
    expect(installCalls).toBe(1);
    expect(first.repaired).toEqual(['antigravity']);
    expect(first.failed).toEqual([]);
    expect(first.verified.antigravity?.version).toBe('1.5.30');
    expect(first.verified.antigravity?.binSha256).toBe(pinnedChecksum.toLowerCase());

    const second = await reconcileDesiredHarnesses(
      { antigravity: { version: '1.5.30', checksum: pinnedChecksum } },
      {
        resolveBinaryPath: (rt) => (rt === 'antigravity' ? targetBin : null),
        installRuntime: async () => {
          installCalls += 1;
          return { ok: true };
        },
      },
    );
    expect(installCalls).toBe(1);
    expect(second.matched).toEqual(['antigravity']);
    expect(second.repaired).toEqual([]);

    writeFakeBinary(binDir, 'antigravity', '1.5.29');
    const third = await reconcileDesiredHarnesses(
      { antigravity: { version: '1.5.30', checksum: pinnedChecksum } },
      {
        resolveBinaryPath: (rt) => (rt === 'antigravity' ? targetBin : null),
        installRuntime: async () => {
          installCalls += 1;
          writeFakeBinary(binDir, 'antigravity', '1.5.30');
          return { ok: true };
        },
      },
    );
    expect(installCalls).toBe(2);
    expect(third.repaired).toEqual(['antigravity']);
    expect(third.failed).toEqual([]);

    const baseInventory: OarRuntimeInventoryEntry[] = [
      {
        runtime: 'antigravity',
        installState: 'available',
        version: '1.5.29',
        installable: true,
        authState: 'logged_in',
        probedAt: Date.now(),
      },
    ];
    const enriched = applyVerifiedHarnessMetadata(baseInventory, third.verified);
    expect(enriched?.[0]?.version).toBe('1.5.30');
    expect(enriched?.[0]?.verifiedVersion).toBe('1.5.30');
    expect(enriched?.[0]?.binSha256).toBe(pinnedChecksum.toLowerCase());
  });
});
