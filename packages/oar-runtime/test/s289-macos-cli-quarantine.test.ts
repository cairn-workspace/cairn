import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InstallationSnapshot } from '@botiverse/oar';
import { OAR_MANAGED_HARNESSES, type OarManagedHarnessRuntime } from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  collectMacOsQuarantineTargets,
  ensureMacOsNoQuarantineEnv,
  installManagedRuntime,
  type ManagedRuntimeLike,
  stripMacOsQuarantine,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s289: macOS CLI quarantine prevention and cleanup across all 24 harnesses', () => {
  it('ensureMacOsNoQuarantineEnv adds --no-quarantine to HOMEBREW_CASK_OPTS on darwin without duplicating', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(ensureMacOsNoQuarantineEnv(env, 'darwin')).toBe('--no-quarantine');
    expect(env.HOMEBREW_CASK_OPTS).toBe('--no-quarantine');

    expect(ensureMacOsNoQuarantineEnv(env, 'darwin')).toBe('--no-quarantine');
    expect(env.HOMEBREW_CASK_OPTS).toBe('--no-quarantine');

    const withExisting: NodeJS.ProcessEnv = { HOMEBREW_CASK_OPTS: '--appdir=/Applications' };
    expect(ensureMacOsNoQuarantineEnv(withExisting, 'darwin')).toBe(
      '--appdir=/Applications --no-quarantine',
    );

    const linuxEnv: NodeJS.ProcessEnv = {};
    expect(ensureMacOsNoQuarantineEnv(linuxEnv, 'linux')).toBeUndefined();
    expect(linuxEnv.HOMEBREW_CASK_OPTS).toBeUndefined();
  });

  it('collectMacOsQuarantineTargets resolves symlink, realpath, and Homebrew Caskroom root without executing the binary', () => {
    const root = mkdtempSync(join(tmpdir(), 's289-cask-'));
    tempDirs.push(root);
    const binDir = join(root, 'opt', 'homebrew', 'bin');
    const caskRoot = join(root, 'opt', 'homebrew', 'Caskroom', 'claude-code');
    const caskVerDir = join(caskRoot, '2.1.300');
    mkdirSync(binDir, { recursive: true });
    mkdirSync(caskVerDir, { recursive: true });

    const realBin = join(caskVerDir, 'claude');
    writeFileSync(realBin, '#!/bin/sh\nexit 0\n');
    chmodSync(realBin, 0o755);
    const linkBin = join(binDir, 'claude');
    symlinkSync(realBin, linkBin);

    const targets = collectMacOsQuarantineTargets('claude', {
      snapshot: { kind: 'available', via: 'executable', command: linkBin, version: '2.1.300' },
      env: { PATH: binDir },
      homeDir: root,
    });

    expect(targets).toContain(linkBin);
    expect(targets).toContain(realBin);
    expect(targets).toContain(caskRoot);
  });

  it('stripMacOsQuarantine is a no-op off darwin and swallows xattr errors cleanly on darwin', async () => {
    const calls: string[] = [];
    const skipped = await stripMacOsQuarantine(['/opt/homebrew/bin/claude'], {
      platform: 'linux',
      runXattr: (target) => {
        calls.push(target);
      },
    });
    expect(skipped).toEqual([]);
    expect(calls).toEqual([]);

    const cleared = await stripMacOsQuarantine(
      [
        '/opt/homebrew/bin/claude',
        '/opt/homebrew/bin/claude',
        '/opt/homebrew/Caskroom/claude-code',
      ],
      {
        platform: 'darwin',
        runXattr: (target) => {
          calls.push(target);
          if (target.includes('Caskroom')) throw new Error('No such xattr');
        },
      },
    );
    expect(calls).toEqual(['/opt/homebrew/bin/claude', '/opt/homebrew/Caskroom/claude-code']);
    expect(cleared).toEqual(['/opt/homebrew/bin/claude']);
  });

  it('installManagedRuntime sets HOMEBREW_CASK_OPTS=--no-quarantine and strips quarantine BEFORE re-probing for all 24 harnesses on darwin', async () => {
    expect(OAR_MANAGED_HARNESSES).toHaveLength(24);
    const root = mkdtempSync(join(tmpdir(), 's289-all24-'));
    tempDirs.push(root);
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });

    for (const descriptor of OAR_MANAGED_HARNESSES) {
      const runtime = descriptor.id as OarManagedHarnessRuntime;
      const binName = descriptor.cliCommand ?? runtime;
      const binPath = join(binDir, binName);
      writeFileSync(binPath, '#!/bin/sh\nexit 0\n');
      chmodSync(binPath, 0o755);

      const events: string[] = [];
      let observedCaskOpts: string | undefined;
      let installed = false;
      const env: NodeJS.ProcessEnv = { PATH: binDir };

      const stub: ManagedRuntimeLike = {
        id: runtime,
        async installation(): Promise<InstallationSnapshot> {
          if (installed) {
            events.push('probe-after');
            return { kind: 'available', via: 'executable', command: binPath, version: '2.0.0' };
          }
          events.push('probe-before');
          return { kind: 'available', via: 'executable', command: binPath, version: '1.0.0' };
        },
        async upgrade() {
          observedCaskOpts = env.HOMEBREW_CASK_OPTS;
          events.push('upgrade');
          installed = true;
          return {
            kind: 'upgraded',
            from: '1.0.0',
            to: '2.0.0',
            output: 'upgraded',
          };
        },
      };

      const outcome = await installManagedRuntime(runtime, {
        runtimes: { [runtime]: stub },
        platform: 'darwin',
        env,
        runXattr: (target) => {
          events.push(`xattr:${target}`);
        },
      });

      expect(outcome.ok).toBe(true);
      expect(outcome.action).toBe('updated');
      expect(observedCaskOpts).toContain('--no-quarantine');

      const upgradeIdx = events.indexOf('upgrade');
      const probeAfterIdx = events.indexOf('probe-after');
      const postUpgradeXattrIdx = events.findIndex(
        (ev, idx) => idx > upgradeIdx && ev === `xattr:${binPath}`,
      );
      expect(upgradeIdx).toBeGreaterThanOrEqual(0);
      expect(postUpgradeXattrIdx).toBeGreaterThan(upgradeIdx);
      expect(postUpgradeXattrIdx).toBeLessThan(probeAfterIdx);
    }
  });
});
