import { describe, expect, it } from 'vitest';
import { OAR_MANAGED_HARNESS_IDS, OAR_MANAGED_HARNESSES } from '../src/contracts/oar-harnesses.js';
import { MANAGED_UPDATE_RUNTIMES } from '../src/models/model-source.js';
import { HARNESS_MANAGED_RUNTIMES, harnessRuntimeSchema } from '../src/protocol/stream.js';

describe('harness runtime list SSOT', () => {
  it('keeps OAR_MANAGED_HARNESSES, OAR_MANAGED_HARNESS_IDS, harnessRuntimeSchema, and MANAGED_UPDATE_RUNTIMES aligned', () => {
    const catalogIds = OAR_MANAGED_HARNESSES.map((entry) => entry.id);
    expect(catalogIds).toEqual([...HARNESS_MANAGED_RUNTIMES]);
    expect([...OAR_MANAGED_HARNESS_IDS]).toEqual([...HARNESS_MANAGED_RUNTIMES]);
    expect(harnessRuntimeSchema.options).toEqual([...HARNESS_MANAGED_RUNTIMES, 'acp']);
    expect([...MANAGED_UPDATE_RUNTIMES]).toEqual([
      'claude-code',
      ...HARNESS_MANAGED_RUNTIMES,
      'doubao',
    ]);
  });
});
