import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import * as capabilities from '../src/machine-oar-runner/capabilities.js';
import * as runnerTypes from '../src/machine-oar-runner/types.js';
import * as runner from '../src/machine-oar-runner.js';

const EXPECTED_MODULES = [
  'types.ts',
  'enrollment.ts',
  'capabilities.ts',
  'presence.ts',
  'workspace-reclaim.ts',
  'stream-handlers.ts',
  'shutdown.ts',
] as const;

describe('machine-oar-runner responsibility split (#6124)', () => {
  test('keeps machine-oar-runner.ts concise and split into focused modules', () => {
    const source = readFileSync(new URL('../src/machine-oar-runner.ts', import.meta.url), 'utf8');
    const lineCount = source.split('\n').length;
    expect(lineCount).toBeLessThanOrEqual(600);
    for (const mod of EXPECTED_MODULES) {
      const url = new URL(`../src/machine-oar-runner/${mod}`, import.meta.url);
      expect(existsSync(url)).toBe(true);
    }
  });

  test('exposes expected entrypoints across split modules', () => {
    expect(typeof runnerTypes.MERGE_STEP_NOTE).toBe('string');
    expect(typeof runnerTypes.SCRATCH_NO_REPO_WORKER_NOTE).toBe('string');
    expect(typeof capabilities.nextAccountRefreshAt).toBe('function');
    expect(typeof capabilities.createCachedAccountProber).toBe('function');
    expect(typeof capabilities.probeComputerName).toBe('function');
    expect(typeof capabilities.probeOsDistribution).toBe('function');
    expect(typeof capabilities.buildOarRunnerPresenceCapabilities).toBe('function');
    expect(typeof runner.connectOarMachineRunner).toBe('function');
  });
});
