import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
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

  test('preserves all public exports on machine-oar-runner.ts', () => {
    expect(typeof runner.MERGE_STEP_NOTE).toBe('string');
    expect(typeof runner.SCRATCH_NO_REPO_WORKER_NOTE).toBe('string');
    expect(typeof runner.nextAccountRefreshAt).toBe('function');
    expect(typeof runner.createCachedAccountProber).toBe('function');
    expect(typeof runner.probeComputerName).toBe('function');
    expect(typeof runner.probeOsDistribution).toBe('function');
    expect(typeof runner.buildOarRunnerPresenceCapabilities).toBe('function');
    expect(typeof runner.connectOarMachineRunner).toBe('function');
  });
});
