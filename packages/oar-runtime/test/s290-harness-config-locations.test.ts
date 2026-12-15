import { type HarnessRuntime, OAR_HARNESS_CATALOG } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { OAR_HARNESS_CONFIG_LOCATIONS } from '../src/harness-config-locations.js';

describe('s290 harness config locations', () => {
  it('covers all OAR_HARNESS_CATALOG harnesses in OAR_HARNESS_CONFIG_LOCATIONS', () => {
    const catalogIds = Object.keys(OAR_HARNESS_CATALOG) as HarnessRuntime[];
    expect(catalogIds.length).toBeGreaterThanOrEqual(24);
    for (const id of catalogIds) {
      const loc = OAR_HARNESS_CONFIG_LOCATIONS[id];
      expect(loc, `missing config locations for harness ${id}`).toBeDefined();
      expect(loc.skillDirs.length).toBeGreaterThan(0);
      expect(loc.mcpConfigPaths.length).toBeGreaterThan(0);
    }
  });
});
