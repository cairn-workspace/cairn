import { describe, expect, test } from 'vitest';
import {
  catalogContextWindow,
  DEFAULT_CONTEXT_WINDOW,
  resolvePiModelDefinition,
} from '../src/services/provider-catalog.js';

describe('provider-catalog 1M context and Pi model definition resolution', () => {
  test('catalogContextWindow resolves builtin models, custom provider fallbacks, and unknown defaults', () => {
    expect(catalogContextWindow('anthropic', 'claude-sonnet-5-5')).toBe(1_000_000);
    expect(catalogContextWindow('anthropic', 'nonexistent-model-xyz')).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(catalogContextWindow('anthropic-ultra', 'claude-sonnet-5-5')).toBe(1_000_000);
    expect(catalogContextWindow('custom-unknown-provider', 'nonexistent-model-xyz')).toBe(
      DEFAULT_CONTEXT_WINDOW,
    );
  });

  test('resolvePiModelDefinition inherits full catalog metadata for custom anthropic-messages models', () => {
    const def = resolvePiModelDefinition(
      {
        providerId: 'anthropic-ultra',
        baseUrl: 'https://api.anthropic.com',
        api: 'anthropic-messages',
        compat: { supportsDeveloperRole: false },
      },
      { id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5' },
    );

    expect(def.contextWindow).toBe(1_000_000);
    expect(def.maxTokens).toBe(128_000);
    expect(def.reasoning).toBe(true);
    expect(def.input).toEqual(['text', 'image']);
    expect(def.cost).toEqual({ input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 });
    expect(def.promptCache).toEqual({ short: 300, long: 3600 });
    expect(def.inputLimits).toBeDefined();
    expect((def.thinkingLevelMap as Record<string, string | null> | undefined)?.off).toBeNull();
    expect((def.compat as Record<string, unknown> | undefined)?.supportsMidConvoEffort).toBe(true);
    expect((def.compat as Record<string, unknown> | undefined)?.forceAdaptiveThinking).toBe(true);
  });

  test('resolvePiModelDefinition omits catalog-only optional fields for unknown custom models', () => {
    const def = resolvePiModelDefinition(
      {
        providerId: 'custom-gw',
        baseUrl: 'https://custom.example.test/v1',
        api: 'openai-completions',
        compat: {},
      },
      { id: 'unknown-model-xyz', name: 'Unknown Model' },
    );

    expect(def.reasoning).toBe(false);
    expect(def.thinkingLevelMap).toBeUndefined();
    expect(def.inputLimits).toBeUndefined();
    expect(def.promptCache).toBeUndefined();
    expect(def.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
  });
});
