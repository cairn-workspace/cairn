import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { defaultGitExec } from '../src/runtime/oar/helper-crew/git-workspace.js';
import {
  MAX_HELPER_DEPTH,
  SHARED_READONLY_HELPER_CONSTRAINT,
} from '../src/runtime/oar/helper-crew/types.js';
import { buildHelperHostTools, HelperCrewManager } from '../src/runtime/oar/helper-crew.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const OAR_DIR = path.resolve(TEST_DIR, '../src/runtime/oar');

const EXPECTED_MODULES = [
  'types.ts',
  'git-workspace.ts',
  'readonly-runtime.ts',
  'launch.ts',
  'status-sync.ts',
  'reclaim.ts',
  'host-tools.ts',
] as const;

describe('helper-crew responsibility split', () => {
  it('keeps helper-crew.ts facade and every sub-module at or below 600 lines', () => {
    const facadeLines = readFileSync(path.join(OAR_DIR, 'helper-crew.ts'), 'utf8').split(
      '\n',
    ).length;
    expect(facadeLines).toBeLessThanOrEqual(600);

    for (const file of EXPECTED_MODULES) {
      const lines = readFileSync(path.join(OAR_DIR, 'helper-crew', file), 'utf8').split(
        '\n',
      ).length;
      expect(lines, `${file} exceeds 600 lines`).toBeLessThanOrEqual(600);
    }
  });

  it('preserves all public runtime exports from helper-crew.ts', () => {
    expect(MAX_HELPER_DEPTH).toBe(1);
    expect(typeof SHARED_READONLY_HELPER_CONSTRAINT).toBe('string');
    expect(typeof defaultGitExec).toBe('function');
    expect(typeof HelperCrewManager).toBe('function');
    expect(typeof buildHelperHostTools).toBe('function');
  });
});
