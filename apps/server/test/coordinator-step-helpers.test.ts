import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createCoordinatorStepHelpers } from '../src/services/coordinator/coordinator-step-helpers.js';
import type { OarCoordinatorSupervisor } from '../src/services/coordinator/oar-coordinator-supervisor.js';
import type { MachineDeps } from '../src/services/machines/machine-deps.js';
import { bootServer } from './helpers.js';

describe('coordinator-step-helpers', () => {
  test('resolves missing thread team/project as null and lists empty live threads on fresh db', async () => {
    const srv = await bootServer();
    const dir = mkdtempSync(join(tmpdir(), 'cairn-coord-helpers-'));
    try {
      const helpers = createCoordinatorStepHelpers({
        db: srv.db,
        machine: { db: srv.db, dataDir: dir } as unknown as MachineDeps,
        storageDir: dir,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        runningSteps: new Map(),
        supervisor: { hasActiveTurn: () => false } as unknown as OarCoordinatorSupervisor,
        now: () => 1_000,
        hasActiveDrain: () => false,
        wake: () => {},
      });

      expect(helpers.threadTeam('missing-thread')).toBeNull();
      expect(helpers.threadProject('missing-thread')).toBeNull();
      expect(helpers.liveThreads()).toEqual([]);
      expect(() => helpers.sweepWorkspaces()).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
