import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  clearBlockedVersionForManualInstall,
  clearBlockedVersionsOnChannelSwitch,
  confirmAppUpdateHealthy,
  createStartupProbationGuard,
  DEFAULT_PROBATION_MS,
  readAppUpdateRollbackState,
  reconcileAppUpdateOnBoot,
  shouldSkipUpdateVersion,
  stageAndSwapAppUpdate,
} from '../src/node/client-host/app-update-rollback.js';

const tempDirs: string[] = [];

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-app-update-rollback-'));
  tempDirs.push(dir);
  return dir;
}

function writeBuildSlot(dir: string, version: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'version.txt'), version, 'utf8');
}

function readBuildSlot(dir: string): string | null {
  const file = join(dir, 'version.txt');
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('client-host app-update-rollback', () => {
  test('stages atomic side-by-side swap, writes pending marker, and promotes to healthy only after window render and probation', async () => {
    const root = makeTempRoot();
    const currentDir = join(root, 'current');
    const stagedDir = join(root, 'incoming-2.0.0');
    writeBuildSlot(currentDir, '1.0.0');
    writeBuildSlot(stagedDir, '2.0.0');

    let clock = 1_000;
    const swap = await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      stagedSourceDir: stagedDir,
      now: () => clock,
    });

    expect(swap.status).toBe('swapped');
    expect(readBuildSlot(currentDir)).toBe('2.0.0');
    expect(readBuildSlot(join(root, 'previous'))).toBe('1.0.0');

    const beforeBoot = readAppUpdateRollbackState(root);
    expect(beforeBoot.pending).toEqual({
      fromVersion: '1.0.0',
      toVersion: '2.0.0',
      startedAt: 1_000,
      attempts: 0,
      maxAttempts: 1,
      deferredSwap: false,
    });

    const boot = await reconcileAppUpdateOnBoot({ rootDir: root, now: () => clock });
    expect(boot.action).toBe('probation');
    if (boot.action !== 'probation') throw new Error('expected probation');
    expect(boot.pending.attempts).toBe(1);
    expect(boot.probationMs).toBe(DEFAULT_PROBATION_MS);

    const earlyBeforeRender = confirmAppUpdateHealthy({
      rootDir: root,
      windowRendered: false,
      elapsedMs: DEFAULT_PROBATION_MS + 1_000,
      now: () => clock + DEFAULT_PROBATION_MS + 1_000,
    });
    expect(earlyBeforeRender.promoted).toBe(false);
    expect(readAppUpdateRollbackState(root).pending).not.toBeNull();

    const earlyBeforeProbation = confirmAppUpdateHealthy({
      rootDir: root,
      windowRendered: true,
      elapsedMs: DEFAULT_PROBATION_MS - 1,
      now: () => clock + DEFAULT_PROBATION_MS - 1,
    });
    expect(earlyBeforeProbation.promoted).toBe(false);
    expect(readAppUpdateRollbackState(root).pending).not.toBeNull();

    clock += DEFAULT_PROBATION_MS;
    const promoted = confirmAppUpdateHealthy({
      rootDir: root,
      windowRendered: true,
      elapsedMs: DEFAULT_PROBATION_MS,
      now: () => clock,
    });
    expect(promoted.promoted).toBe(true);
    expect(promoted.version).toBe('2.0.0');

    const finalState = readAppUpdateRollbackState(root);
    expect(finalState.pending).toBeNull();
    expect(finalState.healthyVersion).toBe('2.0.0');
    expect(finalState.healthyAt).toBe(clock);
    expect(finalState.activeVersion).toBe('2.0.0');
  });

  test('automatically rolls back to previous slot on simulated crash before confirmation and prevents re-download loop', async () => {
    const root = makeTempRoot();
    const currentDir = join(root, 'current');
    const stagedDir = join(root, 'incoming-2.1.0');
    writeBuildSlot(currentDir, '2.0.0');
    writeBuildSlot(stagedDir, '2.1.0');

    let clock = 5_000;
    await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: '2.0.0',
      toVersion: '2.1.0',
      stagedSourceDir: stagedDir,
      now: () => clock,
    });

    const firstLaunch = await reconcileAppUpdateOnBoot({ rootDir: root, now: () => clock });
    expect(firstLaunch.action).toBe('probation');

    clock += 2_000;
    const secondLaunchAfterCrash = await reconcileAppUpdateOnBoot({
      rootDir: root,
      now: () => clock,
    });
    expect(secondLaunchAfterCrash.action).toBe('rolled-back');
    if (secondLaunchAfterCrash.action !== 'rolled-back') throw new Error('expected rollback');
    expect(secondLaunchAfterCrash.fromVersion).toBe('2.1.0');
    expect(secondLaunchAfterCrash.toVersion).toBe('2.0.0');
    expect(secondLaunchAfterCrash.blockedVersion).toBe('2.1.0');

    expect(readBuildSlot(currentDir)).toBe('2.0.0');

    const state = readAppUpdateRollbackState(root);
    expect(state.pending).toBeNull();
    expect(state.activeVersion).toBe('2.0.0');
    expect(shouldSkipUpdateVersion(state, '2.1.0')).toBe(true);
    expect(shouldSkipUpdateVersion(state, '2.1.1')).toBe(false);

    const steadyBoot = await reconcileAppUpdateOnBoot({ rootDir: root, now: () => clock + 1_000 });
    expect(steadyBoot.action).toBe('noop');
  });

  test('clears blocklist on explicit release channel switch and manual install or downgrade', async () => {
    const root = makeTempRoot();
    const currentDir = join(root, 'current');
    const stagedDir = join(root, 'incoming-3.0.0');
    writeBuildSlot(currentDir, '2.9.0');
    writeBuildSlot(stagedDir, '3.0.0');

    await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: '2.9.0',
      toVersion: '3.0.0',
      stagedSourceDir: stagedDir,
      channel: 'preview',
    });
    await reconcileAppUpdateOnBoot({ rootDir: root });
    await reconcileAppUpdateOnBoot({ rootDir: root });

    expect(shouldSkipUpdateVersion(readAppUpdateRollbackState(root), '3.0.0')).toBe(true);

    clearBlockedVersionForManualInstall(root, '3.0.0');
    expect(shouldSkipUpdateVersion(readAppUpdateRollbackState(root), '3.0.0')).toBe(false);

    const stagedAgain = join(root, 'incoming-3.0.1');
    writeBuildSlot(stagedAgain, '3.0.1');
    await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: '2.9.0',
      toVersion: '3.0.1',
      stagedSourceDir: stagedAgain,
      channel: 'preview',
    });
    await reconcileAppUpdateOnBoot({ rootDir: root });
    await reconcileAppUpdateOnBoot({ rootDir: root });
    expect(shouldSkipUpdateVersion(readAppUpdateRollbackState(root), '3.0.1')).toBe(true);

    clearBlockedVersionsOnChannelSwitch(root, 'canary');
    const switched = readAppUpdateRollbackState(root);
    expect(switched.channel).toBe('canary');
    expect(shouldSkipUpdateVersion(switched, '3.0.1')).toBe(false);
  });

  test('runs macOS quarantine cleanup and code signature verification before swap and aborts cleanly on signature failure', async () => {
    const root = makeTempRoot();
    const currentDir = join(root, 'current');
    const stagedDir = join(root, 'incoming-4.0.0');
    writeBuildSlot(currentDir, '3.9.0');
    writeBuildSlot(stagedDir, '4.0.0');

    const calls: string[] = [];
    const failedSwap = await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: '3.9.0',
      toVersion: '4.0.0',
      stagedSourceDir: stagedDir,
      platform: 'darwin',
      macosHooks: {
        clearQuarantine: async (bundlePath) => {
          calls.push(`quarantine:${bundlePath}`);
        },
        verifyCodeSignature: async (bundlePath) => {
          calls.push(`codesign:${bundlePath}`);
          return { ok: false, detail: 'invalid seal' };
        },
      },
    });

    expect(failedSwap.status).toBe('aborted-signature');
    expect(readBuildSlot(currentDir)).toBe('3.9.0');
    expect(readAppUpdateRollbackState(root).pending).toBeNull();
    expect(calls.length).toBe(2);
    expect(calls[0]).toContain('quarantine:');
    expect(calls[1]).toContain('codesign:');
  });

  test('handles Windows locked-file deferred swap cleanly and completes swap on next boot', async () => {
    const root = makeTempRoot();
    const currentDir = join(root, 'current');
    const stagedDir = join(root, 'incoming-5.0.0');
    writeBuildSlot(currentDir, '4.9.0');
    writeBuildSlot(stagedDir, '5.0.0');

    const deferred = await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: '4.9.0',
      toVersion: '5.0.0',
      stagedSourceDir: stagedDir,
      platform: 'win32',
      fsOps: {
        renameSync: () => {
          const err = new Error('EBUSY: resource busy or locked') as NodeJS.ErrnoException;
          err.code = 'EBUSY';
          throw err;
        },
      },
    });

    expect(deferred.status).toBe('deferred');
    expect(readBuildSlot(currentDir)).toBe('4.9.0');
    const pendingState = readAppUpdateRollbackState(root);
    expect(pendingState.pending?.deferredSwap).toBe(true);

    const boot = await reconcileAppUpdateOnBoot({ rootDir: root });
    expect(boot.action).toBe('probation');
    expect(readBuildSlot(currentDir)).toBe('5.0.0');
    expect(readBuildSlot(join(root, 'previous'))).toBe('4.9.0');
  });

  test('recovers idempotently after power loss mid-swap when current slot is missing and previous slot is intact', async () => {
    const root = makeTempRoot();
    const currentDir = join(root, 'current');
    const stagedDir = join(root, 'incoming-6.0.0');
    writeBuildSlot(currentDir, '5.9.0');
    writeBuildSlot(stagedDir, '6.0.0');

    await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: '5.9.0',
      toVersion: '6.0.0',
      stagedSourceDir: stagedDir,
    });
    await reconcileAppUpdateOnBoot({ rootDir: root });

    rmSync(currentDir, { recursive: true, force: true });

    const recovered = await reconcileAppUpdateOnBoot({ rootDir: root });
    expect(recovered.action).toBe('rolled-back');
    expect(readBuildSlot(currentDir)).toBe('5.9.0');

    const idempotent = await reconcileAppUpdateOnBoot({ rootDir: root });
    expect(idempotent.action).toBe('noop');
    expect(readBuildSlot(currentDir)).toBe('5.9.0');
  });

  test('gracefully skips rollback on first install when no previous slot exists and records diagnostic', async () => {
    const root = makeTempRoot();
    const stagedDir = join(root, 'incoming-1.0.0');
    writeBuildSlot(stagedDir, '1.0.0');

    await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: null,
      toVersion: '1.0.0',
      stagedSourceDir: stagedDir,
    });
    await reconcileAppUpdateOnBoot({ rootDir: root });

    const afterCrash = await reconcileAppUpdateOnBoot({ rootDir: root });
    expect(afterCrash.action).toBe('rollback-skipped-no-previous-slot');
    if (afterCrash.action !== 'rollback-skipped-no-previous-slot') throw new Error('expected skip');
    expect(afterCrash.failedVersion).toBe('1.0.0');
    expect(afterCrash.diagnostic).toContain('no previous slot');

    const state = readAppUpdateRollbackState(root);
    expect(state.pending).toBeNull();
    expect(state.lastDiagnostic).toContain('no previous slot');
  });

  test('probation guard promotes only after window render and timer survival and respects cancel', async () => {
    const root = makeTempRoot();
    const currentDir = join(root, 'current');
    const stagedDir = join(root, 'incoming-7.0.0');
    writeBuildSlot(currentDir, '6.9.0');
    writeBuildSlot(stagedDir, '7.0.0');

    await stageAndSwapAppUpdate({
      rootDir: root,
      fromVersion: '6.9.0',
      toVersion: '7.0.0',
      stagedSourceDir: stagedDir,
    });
    await reconcileAppUpdateOnBoot({ rootDir: root });

    let scheduledCallback: (() => void) | null = null;
    let cleared = false;
    const promotedVersions: string[] = [];
    const guard = createStartupProbationGuard({
      rootDir: root,
      probationMs: 15_000,
      schedule: (fn) => {
        scheduledCallback = fn;
        return 1;
      },
      unschedule: () => {
        cleared = true;
      },
      onPromoted: (version) => promotedVersions.push(version),
    });

    guard.markWindowRendered();
    expect(scheduledCallback).not.toBeNull();
    expect(readAppUpdateRollbackState(root).pending).not.toBeNull();

    guard.cancel();
    expect(cleared).toBe(true);
    expect(readAppUpdateRollbackState(root).pending).not.toBeNull();

    const guard2 = createStartupProbationGuard({
      rootDir: root,
      probationMs: 15_000,
      schedule: (fn) => {
        scheduledCallback = fn;
        return 2;
      },
      unschedule: () => {},
      onPromoted: (version) => promotedVersions.push(version),
    });
    guard2.markWindowRendered();
    if (!scheduledCallback) throw new Error('expected scheduled callback');
    (scheduledCallback as () => void)();

    expect(promotedVersions).toEqual(['7.0.0']);
    expect(readAppUpdateRollbackState(root).healthyVersion).toBe('7.0.0');
    expect(readAppUpdateRollbackState(root).pending).toBeNull();
  });
});
