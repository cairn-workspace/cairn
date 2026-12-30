import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, test } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const GATE_MODULE_URL = pathToFileURL(resolve(REPO_ROOT, 'scripts/gates/dune-slot-gate.mjs')).href;

interface DuneViolation {
  readonly rule: string;
  readonly filePath: string;
  readonly offset: number;
}

async function scanViolations(): Promise<readonly DuneViolation[]> {
  const mod = (await import(GATE_MODULE_URL)) as {
    readonly scanRepositoryDuneViolations: (rootDir: string) => readonly DuneViolation[];
  };
  return mod.scanRepositoryDuneViolations(REPO_ROOT);
}

describe('issue #8340: single-writer burn-down for deleteTodo and todo.phase', () => {
  test('zero single-writer:deleteTodo violations remain across the repository', async () => {
    const violations = (await scanViolations()).filter(
      (f) => f.rule === 'single-writer:deleteTodo',
    );
    expect(violations).toEqual([]);
  });

  test('zero single-writer:todo.phase violations remain across the repository', async () => {
    const violations = (await scanViolations()).filter(
      (f) => f.rule === 'single-writer:todo.phase',
    );
    expect(violations).toEqual([]);
  });
});
