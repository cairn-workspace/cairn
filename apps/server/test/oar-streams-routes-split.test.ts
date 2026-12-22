import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createOarStreamRoutes,
  oarStreamStoreOf,
  oarWorkerDispatchOf,
  oarWorkerTodoSyncDepsOf,
  projectCoordinatorEntriesToStreamRecords,
  registerMachineOarStreamRoutes,
  stopOarSessionByOwner,
} from '../src/routes/oar-streams.js';

const ROUTES_DIR = resolve(import.meta.dirname, '../src/routes');
const SUBMODULES = [
  'oar-streams/schemas.ts',
  'oar-streams/shared.ts',
  'oar-streams/provider-failure.ts',
  'oar-streams/machine-host-tools.ts',
  'oar-streams/machine-host-attachments.ts',
  'oar-streams/machine-session-streams.ts',
  'oar-streams/machine-session-status.ts',
  'oar-streams/owner-sse-replay.ts',
  'oar-streams/owner-control.ts',
] as const;

describe('oar-streams route module split', () => {
  it('keeps apps/server/src/routes/oar-streams.ts as a thin facade under 120 lines', () => {
    const lines = readFileSync(resolve(ROUTES_DIR, 'oar-streams.ts'), 'utf8').split('\n').length;
    expect(lines).toBeLessThan(120);
  });

  it('splits responsibilities into bounded sub-modules under 650 lines each', () => {
    for (const relPath of SUBMODULES) {
      const lines = readFileSync(resolve(ROUTES_DIR, relPath), 'utf8').split('\n').length;
      expect(lines, `${relPath} should stay bounded`).toBeGreaterThan(20);
      expect(lines, `${relPath} should stay under 650 lines`).toBeLessThan(650);
    }
  });

  it('preserves all public exports from routes/oar-streams.ts', () => {
    expect(typeof oarStreamStoreOf).toBe('function');
    expect(typeof oarWorkerDispatchOf).toBe('function');
    expect(typeof oarWorkerTodoSyncDepsOf).toBe('function');
    expect(typeof projectCoordinatorEntriesToStreamRecords).toBe('function');
    expect(typeof registerMachineOarStreamRoutes).toBe('function');
    expect(typeof createOarStreamRoutes).toBe('function');
    expect(typeof stopOarSessionByOwner).toBe('function');
  });

  it('projects coordinator stream records with expected defaults', () => {
    const projected = projectCoordinatorEntriesToStreamRecords(
      [
        {
          sessionId: 'old',
          runEpoch: 9,
          globalSeq: 99,
          oarSeq: 0,
          at: 1000,
          kind: 'assistant',
          payload: { text: 'hello' },
        },
      ],
      { sessionId: 'coord-1' },
    );
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      sessionId: 'coord-1',
      runEpoch: 1,
      globalSeq: 1,
      oarSeq: 0,
    });
  });
});
