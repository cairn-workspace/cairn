import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OarCoordinatorSupervisor,
  runNoToolsOarTurn,
} from '../src/services/coordinator/oar-coordinator-supervisor.js';

const COORD_DIR = resolve(import.meta.dirname, '../src/services/coordinator');
const SUBMODULES = [
  'oar-coordinator-supervisor/types.ts',
  'oar-coordinator-supervisor/prompts.ts',
  'oar-coordinator-supervisor/no-tools-turn.ts',
  'oar-coordinator-supervisor/session-lifecycle.ts',
  'oar-coordinator-supervisor/compaction.ts',
  'oar-coordinator-supervisor/turn-execution.ts',
  'oar-coordinator-supervisor/steer.ts',
] as const;

describe('oar-coordinator-supervisor responsibility split (#6117)', () => {
  it('keeps oar-coordinator-supervisor.ts concise under 450 lines', () => {
    const lines = readFileSync(resolve(COORD_DIR, 'oar-coordinator-supervisor.ts'), 'utf8').split(
      '\n',
    ).length;
    expect(lines).toBeLessThan(450);
  });

  it('splits responsibilities into focused submodules under 1000 lines each', () => {
    for (const relPath of SUBMODULES) {
      const fullPath = resolve(COORD_DIR, relPath);
      expect(existsSync(fullPath), `${relPath} should exist`).toBe(true);
      const lines = readFileSync(fullPath, 'utf8').split('\n').length;
      expect(lines, `${relPath} should stay non-trivial`).toBeGreaterThan(20);
      expect(lines, `${relPath} should stay bounded`).toBeLessThan(1000);
    }
  });

  it('preserves primary runtime exports on oar-coordinator-supervisor.ts', () => {
    expect(typeof OarCoordinatorSupervisor).toBe('function');
    expect(typeof runNoToolsOarTurn).toBe('function');
  });
});
