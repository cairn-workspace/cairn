import { describe, expect, it } from 'vitest';
import {
  isModelStop,
  pickModelBodySchema,
  UNAVAILABLE_FAVORITES_MAX,
} from '../src/models/model-unavailable.js';

describe('model-unavailable', () => {
  it('exposes UNAVAILABLE_FAVORITES_MAX and recognizes all model stop codes', () => {
    expect(UNAVAILABLE_FAVORITES_MAX).toBe(3);

    for (const code of [
      'auth',
      'quota',
      'rate_limit',
      'rate_limit_exhausted',
      'spend_limit',
      'model_unavailable',
    ]) {
      expect(isModelStop(code)).toBe(true);
    }

    for (const nonStop of [
      null,
      undefined,
      '',
      'timeout',
      'network',
      'AUTH',
      'unknown',
      'toString',
    ]) {
      expect(isModelStop(nonStop)).toBe(false);
    }
  });

  it('validates pickModelBodySchema non-blank provider/modelId and nullable thinkingLevel', () => {
    expect(
      pickModelBodySchema.parse({
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-6',
        thinkingLevel: null,
      }),
    ).toEqual({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-6',
      thinkingLevel: null,
    });

    expect(
      pickModelBodySchema.parse({
        provider: 'openai',
        modelId: 'gpt-5',
        thinkingLevel: 'high',
      }),
    ).toEqual({
      provider: 'openai',
      modelId: 'gpt-5',
      thinkingLevel: 'high',
    });

    for (const invalid of [
      { provider: '', modelId: 'gpt-5', thinkingLevel: null },
      { provider: '   ', modelId: 'gpt-5', thinkingLevel: null },
      { provider: 'openai', modelId: '', thinkingLevel: null },
      { provider: 'openai', modelId: '   ', thinkingLevel: null },
      { provider: 'openai', modelId: 'gpt-5' },
      { provider: 'openai', modelId: 'gpt-5', thinkingLevel: 'invalid-level' },
    ]) {
      expect(pickModelBodySchema.safeParse(invalid).success).toBe(false);
    }
  });
});
