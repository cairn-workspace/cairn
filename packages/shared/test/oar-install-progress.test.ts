import { describe, expect, it } from 'vitest';
import {
  oarRuntimeInstallProgressPhaseSchema,
  oarRuntimeInstallProgressSchema,
  oarRuntimeInstallProgressUnitSchema,
} from '../src/contracts/oar-install-progress.js';

describe('oar-install-progress', () => {
  it('validates unit and phase enum schemas', () => {
    for (const unit of ['bytes', 'packages', 'percent']) {
      expect(oarRuntimeInstallProgressUnitSchema.parse(unit)).toBe(unit);
    }
    expect(oarRuntimeInstallProgressUnitSchema.safeParse('files').success).toBe(false);

    for (const phase of ['started', 'progress', 'completed', 'failed']) {
      expect(oarRuntimeInstallProgressPhaseSchema.parse(phase)).toBe(phase);
    }
    expect(oarRuntimeInstallProgressPhaseSchema.safeParse('queued').success).toBe(false);
  });

  it('validates oarRuntimeInstallProgressSchema boundaries and optional fields', () => {
    const minimal = {
      stageIndex: 0,
      totalStages: 1,
      step: 'download',
      phase: 'started' as const,
    };
    expect(oarRuntimeInstallProgressSchema.parse(minimal)).toEqual(minimal);

    const full = {
      stageIndex: 2,
      totalStages: 4,
      step: 's'.repeat(128),
      phase: 'progress' as const,
      completed: 0,
      total: 100.5,
      unit: 'percent' as const,
      message: 'm'.repeat(400),
    };
    expect(oarRuntimeInstallProgressSchema.parse(full)).toEqual(full);

    for (const invalid of [
      { ...minimal, stageIndex: -1 },
      { ...minimal, stageIndex: 0.5 },
      { ...minimal, totalStages: 0 },
      { ...minimal, totalStages: -2 },
      { ...minimal, totalStages: 1.5 },
      { ...minimal, step: '' },
      { ...minimal, step: 's'.repeat(129) },
      { ...minimal, phase: 'cancelled' },
      { ...minimal, completed: -0.1 },
      { ...minimal, total: -1 },
      { ...minimal, unit: 'kb' },
      { ...minimal, message: 'm'.repeat(401) },
    ]) {
      expect(oarRuntimeInstallProgressSchema.safeParse(invalid).success).toBe(false);
    }
  });
});
