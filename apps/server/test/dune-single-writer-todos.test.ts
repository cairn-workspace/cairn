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

const MIGRATED_PHASE_FILES = new Set([
  'apps/server/src/services/projects/main-catch-up.ts',
  'apps/server/src/services/schedules/scheduler-fire.ts',
  'apps/server/src/services/tasks/build-stop.ts',
  'apps/server/src/services/tasks/task-ship.ts',
  'apps/server/src/services/oar/oar-session-handoff.ts',
  'apps/server/src/services/oar/worker-scope-dispatch.ts',
  'apps/server/src/services/oar/worker-todo-sync-lifecycle.ts',
  'apps/server/src/services/oar/worker-todo-sync-state.ts',
]);

describe('issue #8340: single-writer burn-down for deleteTodo and non-coordinator todo.phase', () => {
  test('zero single-writer:deleteTodo violations remain across the repository', async () => {
    const violations = (await scanViolations()).filter(
      (f) => f.rule === 'single-writer:deleteTodo',
    );
    expect(violations).toEqual([]);
  });

  test('migrated project, schedule, task, and oar files have zero single-writer:todo.phase violations', async () => {
    const violations = (await scanViolations()).filter(
      (f) => f.rule === 'single-writer:todo.phase' && MIGRATED_PHASE_FILES.has(f.filePath),
    );
    expect(violations).toEqual([]);
  });
});
