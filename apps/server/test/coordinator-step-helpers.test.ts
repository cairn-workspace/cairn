import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { createCoordinatorStepHelpers } from '../src/services/coordinator/coordinator-step-helpers.js';
import { bootServer } from './helpers.js';

describe('coordinator-step-helpers', () => {
  test('resolves missing thread team/project as null and lists empty live threads on fresh db', async () => {
    const srv = await bootServer();
    const dir = mkdtempSync(join(tmpdir(), 'cairn-coord-helpers-'));
    try {
      const helpers = createCoordinatorStepHelpers({
        db: srv.db,
        machine: { ...srv.svc, attachmentsDir: srv.attachmentsDir, dataDir: dir },
        storageDir: dir,
        logger: { info: () => {}, warn: () => {}, error: () => {} },
        runningSteps: new Map(),
        supervisor: { hasActiveTurn: () => false },
        now: () => 1_000,
        hasActiveDrain: () => false,
        wake: () => {},
      });

      expect(helpers.threadTeam('missing-thread')).toBeNull();
      expect(helpers.threadProject('missing-thread')).toBeNull();
      expect(helpers.liveThreads()).toEqual([]);
      expect(() => helpers.sweepWorkspaces()).not.toThrow();
    } finally {
      srv.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
