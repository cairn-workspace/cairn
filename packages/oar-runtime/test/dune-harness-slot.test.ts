import { describe, expect, test } from 'vitest';
import { defineHarness } from '../src/dune-harness-slot.js';

describe('dune harness slot (#8181)', () => {
  test('defineHarness registers typed capabilities including nativeSideQuestion and required hooks', () => {
    const harness = defineHarness({
      id: 'claude',
      capabilities: {
        nativeSideQuestion: true,
        supportsModelSelection: true,
        supportsAccountIsolation: true,
        mcpLoadingTier: 'native_lazy_list',
      },
      quotaNormalizer: () => [],
      preambleFallback: (prompt) => prompt,
      translator: (raw) => raw,
    });

    expect(harness.id).toBe('claude');
    expect(harness.capabilities.nativeSideQuestion).toBe(true);
    expect(harness.preambleFallback('hello')).toBe('hello');
    expect(Object.isFrozen(harness)).toBe(true);
    expect(Object.isFrozen(harness.capabilities)).toBe(true);
  });

  test('defineHarness rejects unknown harness ids and missing required hook functions', () => {
    expect(() =>
      defineHarness({
        id: 'not-a-real-harness' as unknown as 'claude',
        capabilities: {
          nativeSideQuestion: false,
          supportsModelSelection: false,
          supportsAccountIsolation: false,
          mcpLoadingTier: 'native_always_load',
        },
        quotaNormalizer: () => [],
        preambleFallback: (p) => p,
        translator: (raw) => raw,
      }),
    ).toThrow(/harness/i);

    expect(() =>
      defineHarness({
        id: 'codex',
        capabilities: {
          nativeSideQuestion: false,
          supportsModelSelection: true,
          supportsAccountIsolation: true,
          mcpLoadingTier: 'native_always_load',
        },
        quotaNormalizer: null as unknown as () => [],
        preambleFallback: (p) => p,
        translator: (raw) => raw,
      }),
    ).toThrow(/quotaNormalizer/);
  });
});
