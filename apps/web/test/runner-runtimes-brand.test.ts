import { OAR_HARNESS_CATALOG, OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { Box } from 'lucide-react';
import { describe, expect, it } from 'vitest';
import { engineMarkFor, engineRuntimeOf } from '../src/components/model-identity.js';
import { runtimeBrandMarkFor } from '../src/components/runtime-brand-icon.js';
import { OAR_BRAND_ASSETS } from '../src/icons/oar-brands.js';

describe('s157b: every harness runtime brand icon coverage', () => {
  it('resolves every OAR managed runtime (16 built-in + 8 community) and acp to a non-fallback mark', () => {
    const allIds: Array<keyof typeof OAR_HARNESS_CATALOG> = [
      ...OAR_MANAGED_HARNESSES.map((h) => h.id),
      'acp',
    ];
    expect(allIds).toHaveLength(25);
    for (const id of allIds) {
      expect(OAR_HARNESS_CATALOG[id]).toBeDefined();
      expect(engineRuntimeOf(id)).toBeTruthy();
      expect(engineMarkFor(id)).not.toBe(Box);
      expect(runtimeBrandMarkFor(id)).not.toBeNull();
    }
  });

  it('embeds offline light/dark SVG data URIs from @botiverse/oar/brands for all 16 built-in runtimes', () => {
    const builtins = OAR_MANAGED_HARNESSES.filter((h) => !h.community).map((h) => h.id);
    expect(builtins).toHaveLength(16);
    for (const id of builtins) {
      const asset = OAR_BRAND_ASSETS[id];
      expect(asset, `missing brand asset for ${id}`).toBeDefined();
      expect(asset?.light.startsWith('data:image/svg+xml,')).toBe(true);
      expect(asset?.dark.startsWith('data:image/svg+xml,')).toBe(true);
    }
  });
});
