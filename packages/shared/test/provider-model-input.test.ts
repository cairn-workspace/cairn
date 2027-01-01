import { describe, expect, it } from 'vitest';
import { resolveModelInput } from '../src/models/provider-model-input.js';
import { PROVIDER_PRESET_DEFAULTS } from '../src/models/provider-preset-data.js';

describe('provider-model-input', () => {
  it('prefers explicit model.input, falls back to preset declared input, and defaults to text-only', () => {
    const presetWithImage = Object.values(PROVIDER_PRESET_DEFAULTS)
      .flatMap((preset) => preset.models)
      .find((model) => model.input?.includes('image'));
    expect(presetWithImage).toBeDefined();

    if (presetWithImage) {
      expect(resolveModelInput({ id: presetWithImage.id })).toEqual(presetWithImage.input);
      expect(resolveModelInput({ id: presetWithImage.id, input: ['text'] })).toEqual(['text']);
    }

    expect(resolveModelInput({ id: 'unknown-custom-model-xyz' })).toEqual(['text']);
    expect(resolveModelInput({ id: 'unknown-custom-model-xyz', input: ['text', 'image'] })).toEqual(
      ['text', 'image'],
    );
  });
});
