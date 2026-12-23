import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import * as selfUpdateArchive from '../src/self-update/archive.js';
import * as selfUpdateInstall from '../src/self-update/install.js';
import * as selfUpdateState from '../src/self-update/state.js';
import * as selfUpdate from '../src/self-update.js';

const EXPECTED_MODULES = ['state.ts', 'install.ts', 'archive.ts'] as const;

describe('self-update responsibility split (#6259)', () => {
  test('keeps self-update.ts concise and split into focused modules', () => {
    const source = readFileSync(new URL('../src/self-update.ts', import.meta.url), 'utf8');
    const lineCount = source.split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(420);
    for (const mod of EXPECTED_MODULES) {
      const url = new URL(`../src/self-update/${mod}`, import.meta.url);
      expect(existsSync(url)).toBe(true);
    }
  });

  test('preserves public runtime exports from self-update.ts', () => {
    expect(selfUpdate.SELF_UPDATE_EXIT_CODE).toBe(75);
    expect(typeof selfUpdate.RUNNER_SELF_UPDATE_DOWNLOAD_TIMEOUT_MS).toBe('number');
    expect(typeof selfUpdate.RUNNER_PROBATION_SUSTAINED_MS).toBe('number');
    expect(typeof selfUpdate.RUNNER_PREBOOT_DEADLINE_MS).toBe('number');
    expect(typeof selfUpdate.selfUpdatePaths).toBe('function');
    expect(typeof selfUpdate.readRunnerReleaseVersion).toBe('function');
    expect(typeof selfUpdate.readSelfUpdateState).toBe('function');
    expect(typeof selfUpdate.updateSelfUpdateState).toBe('function');
    expect(typeof selfUpdate.recordVersionFailure).toBe('function');
    expect(typeof selfUpdate.clearSettledFailures).toBe('function');
    expect(typeof selfUpdate.readHealthyRecord).toBe('function');
    expect(typeof selfUpdate.clearHealthyRecord).toBe('function');
    expect(typeof selfUpdate.classifyRunnerInstall).toBe('function');
    expect(typeof selfUpdate.syncBaseBinaryOverride).toBe('function');
    expect(typeof selfUpdate.resolveSlotEntryPath).toBe('function');
    expect(typeof selfUpdate.pruneOldVersionSlots).toBe('function');
    expect(typeof selfUpdate.idleRunnerAutoUpdateReport).toBe('function');
    expect(typeof selfUpdate.createRunnerSelfUpdater).toBe('function');
  });

  test('exposes expected entrypoints across split modules', () => {
    expect(typeof selfUpdateState.emptySelfUpdateState).toBe('function');
    expect(typeof selfUpdateState.writeSelfUpdateState).toBe('function');
    expect(typeof selfUpdateState.writeHealthyRecord).toBe('function');
    expect(typeof selfUpdateState.isVersionSuppressed).toBe('function');
    expect(typeof selfUpdateState.writeJson0600).toBe('function');
    expect(typeof selfUpdateInstall.classifyRunnerInstall).toBe('function');
    expect(typeof selfUpdateInstall.isRunnerWorkIdle).toBe('function');
    expect(typeof selfUpdateInstall.pruneOldVersionSlots).toBe('function');
    expect(typeof selfUpdateArchive.extractRunnerArchive).toBe('function');
    expect(typeof selfUpdateArchive.readSlotVerifiedMarker).toBe('function');
    expect(typeof selfUpdateArchive.downloadAndVerifyArchive).toBe('function');
    expect(typeof selfUpdateArchive.smokeTestSlot).toBe('function');
  });
});
