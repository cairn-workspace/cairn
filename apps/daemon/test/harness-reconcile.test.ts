import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256File } from '@cairn/shared/managed-bin';
import { describe, expect, test } from 'vitest';
import {
  HarnessReconcileTracker,
  harnessLaunchEnv,
  reconcileDesiredHarnesses,
  resolveManagedHarnessBinaryPath,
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

  test('resolveManagedHarnessBinaryPath falls back to PATH when managed bin dir is absent (#9472)', () => {
    const dir = testTempDir('harness-path-fallback-');
    const pathBinDir = join(dir, 'usr-local-bin');
    const installed = writeFakeCli(pathBinDir, 'claude', 'echo "2.1.0"');
    const home = join(dir, '.cairn');
    const found = resolveManagedHarnessBinaryPath(home, 'claude', {
      platform: 'linux',
      env: { PATH: pathBinDir },
    });
    expect(found).toBe(installed);
  });

  test('resolveManagedHarnessBinaryPath prefers managed bin dir over PATH and supports win32 PATH (#9472)', () => {
    const dir = testTempDir('harness-path-precedence-');
    const home = join(dir, '.cairn');
    const managedDir = join(home, 'runtimes', 'claude', 'current', 'bin');
    const pathDir = join(dir, 'usr-local-bin');
    const managedBin = writeFakeCli(managedDir, 'claude', 'echo "2.1.0"');
    writeFakeCli(pathDir, 'claude', 'echo "2.0.0"');
    expect(
      resolveManagedHarnessBinaryPath(home, 'claude', {
        platform: 'linux',
        env: { PATH: pathDir },
      }),
    ).toBe(managedBin);

    const winBin = 'C:\\Tools\\claude.cmd';
    expect(
      resolveManagedHarnessBinaryPath('C:\\Users\\Alice\\.cairn', 'claude', {
        platform: 'win32',
        env: { PATH: 'C:\\Windows\\System32;C:\\Tools' },
        exists: (candidate) => candidate === winBin,
      }),
    ).toBe(winBin);
  });

  test('reconcileDesiredHarnesses matches PATH-installed harness without logging missing or reinstalling (#9472)', async () => {
    const dir = testTempDir('harness-reconcile-path-');
    const pathDir = join(dir, 'bin');
    writeFakeCli(pathDir, 'claude', 'echo "claude 2.1.0"');
    const home = join(dir, '.cairn');
    const logs: string[] = [];
    let installs = 0;
    const res = await reconcileDesiredHarnesses(
      { claude: { version: '2.1.0' } },
      {
        resolveBinaryPath: (rt) =>
          resolveManagedHarnessBinaryPath(home, rt, { platform: 'linux', env: { PATH: pathDir } }),
        installRuntime: async () => {
          installs += 1;
          return { ok: true };
        },
        log: (msg) => logs.push(msg),
      },
    );
    expect(res.matched).toEqual(['claude']);
    expect(res.repaired).toEqual([]);
    expect(res.failed).toEqual([]);
    expect(installs).toBe(0);
    expect(logs).toEqual([]);
  });

  test('HarnessReconcileTracker suppresses 30s repeats, backs off on failures, and respects pin changes and force (#9472)', () => {
    const tracker = new HarnessReconcileTracker({
      matchedIntervalMs: 30 * 60 * 1000,
      failedBaseMs: 5 * 60 * 1000,
      failedMaxMs: 30 * 60 * 1000,
    });
    const desired = { claude: { version: '2.1.0' }, codex: { version: '0.118.0' } };
    expect(tracker.shouldRun(desired, { now: 1_000 })).toBe(true);
    tracker.recordResult(desired, false, 1_000);
    expect(tracker.shouldRun(desired, { now: 31_000 })).toBe(false);
    expect(tracker.shouldRun(desired, { now: 1_000 + 30 * 60 * 1000 })).toBe(true);
    expect(tracker.shouldRun(desired, { force: true, now: 31_000 })).toBe(true);
    expect(
      tracker.shouldRun(
        { claude: { version: '2.1.1' }, codex: { version: '0.118.0' } },
        { now: 31_000 },
      ),
    ).toBe(true);

    tracker.recordResult(desired, true, 10_000);
    expect(tracker.shouldRun(desired, { now: 40_000 })).toBe(false);
    expect(tracker.shouldRun(desired, { now: 10_000 + 5 * 60 * 1000 })).toBe(true);
    tracker.recordResult(desired, true, 10_000 + 5 * 60 * 1000);
    expect(tracker.shouldRun(desired, { now: 10_000 + 10 * 60 * 1000 })).toBe(false);
    expect(tracker.shouldRun(desired, { now: 10_000 + 15 * 60 * 1000 })).toBe(true);
  });
});
