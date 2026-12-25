import { type Api, type Model, normalizeContext, type Provider } from '@earendil-works/pi-ai';
import { describe, expect, test, vi } from 'vitest';
import {
  CODEX_API,
  CODEX_BASE_URL,
  CODEX_PROVIDER_ID,
} from '../src/services/coordinator/codex-login.js';
import {
  builtinModelIds,
  catalogContextWindow,
  catalogModelCost,
  DEFAULT_CONTEXT_WINDOW,
  inServerThinking,
  isBuiltinProvider,
  MAX_OUTPUT_TOKENS_PER_REQUEST,
  piThinking,
  resolvePiModelDefinition,
  stepModelContextWindow,
  stepProvider,
} from '../src/services/providers/provider-catalog.js';

function chatModels(provider: Provider | null): Model<Api>[] {
  return (provider?.getAllModels?.() ?? []).filter((m): m is Model<Api> => 'reasoning' in m);
}

function authInput(key?: string) {
  return {
    ctx: {
      env: async () => undefined,
      fileExists: async () => false,
    },
    credential: key === undefined ? undefined : { type: 'api_key' as const, key },
    signal: new AbortController().signal,
  };
}

describe('provider-catalog 1M context and Pi model definition resolution', () => {
  test('catalogContextWindow resolves builtin models, custom provider fallbacks, and unknown defaults', () => {
    expect(catalogContextWindow('anthropic', 'claude-sonnet-5-5')).toBe(1_000_000);
    expect(catalogContextWindow('anthropic', 'nonexistent-model-xyz')).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(catalogContextWindow('anthropic-ultra', 'claude-sonnet-5-5')).toBe(1_000_000);
    expect(catalogContextWindow('custom-unknown-provider', 'nonexistent-model-xyz')).toBe(
      DEFAULT_CONTEXT_WINDOW,
    );
  });

  test('isBuiltinProvider, builtinModelIds, and catalogModelCost expose builtin catalog metadata', () => {
    expect(isBuiltinProvider('anthropic')).toBe(true);
    expect(isBuiltinProvider('custom-unknown-provider')).toBe(false);

    expect(builtinModelIds('anthropic').has('claude-sonnet-5-5')).toBe(true);
    expect(builtinModelIds('custom-unknown-provider').size).toBe(0);

    expect(catalogModelCost('anthropic', 'claude-sonnet-5-5')).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheWrite: 2.5,
    });
    expect(catalogModelCost('custom-unknown-provider', 'nonexistent-model-xyz')).toBeUndefined();
  });

  test('catalog models never ask for more output tokens per request than the shared cap, while an owner-declared value is kept', () => {
    const iceman = resolvePiModelDefinition(
      {
        providerId: 'opencode-go',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        api: 'openai-completions',
      },
      { id: 'iceman-contributor-free', name: 'Iceman Contributor Free' },
    );
    expect(iceman.maxTokens).toBe(MAX_OUTPUT_TOKENS_PER_REQUEST);

    const declared = resolvePiModelDefinition(
      {
        providerId: 'opencode-go',
        baseUrl: 'https://opencode.ai/inference/go/openai/v1',
        api: 'openai-completions',
      },
      { id: 'iceman-contributor-free', name: 'Iceman', maxTokens: 100_000 },
    );
    expect(declared.maxTokens).toBe(100_000);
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
    expect(def.maxTokens).toBe(MAX_OUTPUT_TOKENS_PER_REQUEST);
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
    expect(def.compat).toBeUndefined();
    expect(def.contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
  });

  test('piThinking resolves reasoning levels and medium default while returning empty for non-reasoning or unknown models', () => {
    const sonnet = piThinking(
      { providerId: 'anthropic', api: 'anthropic-messages' },
      'claude-sonnet-5-5',
    );
    expect(sonnet.levels.length).toBeGreaterThan(0);
    expect(sonnet.resolvesTo).toBe('medium');

    const codex = piThinking({ providerId: CODEX_PROVIDER_ID }, 'gpt-5.6-luna');
    expect(codex.levels.length).toBeGreaterThan(0);
    expect(codex.resolvesTo).toBe('medium');

    const nonReasoning = piThinking({ providerId: 'openai', api: 'openai-responses' }, 'gpt-4.1');
    expect(nonReasoning).toEqual({ levels: [] });

    const unknown = piThinking({ providerId: 'custom-gw' }, 'nonexistent-model-xyz');
    expect(unknown).toEqual({ levels: [] });
  });

  test('inServerThinking filters off and computes resolvesTo across anthropic, non-anthropic, and non-reasoning models', () => {
    const sonnet = inServerThinking(
      { providerId: 'anthropic', api: 'anthropic-messages' },
      'claude-sonnet-5-5',
    );
    expect(sonnet.levels.length).toBeGreaterThan(0);
    expect(sonnet.levels).not.toContain('off');
    expect(sonnet.resolvesTo).toBe('high');

    const fable = inServerThinking(
      { providerId: 'anthropic', api: 'anthropic-messages' },
      'claude-fable-5',
    );
    expect(fable.levels.length).toBeGreaterThan(0);
    expect(fable.levels).not.toContain('off');
    expect(fable.resolvesTo).toBeUndefined();
    expect('resolvesTo' in fable).toBe(false);

    const gpt5 = inServerThinking({ providerId: 'openai', api: 'openai-responses' }, 'gpt-5.4-pro');
    expect(gpt5.levels.length).toBeGreaterThan(0);
    expect(gpt5.levels).not.toContain('off');
    expect(gpt5.resolvesTo).toBeUndefined();

    const haiku = inServerThinking(
      { providerId: 'anthropic', api: 'anthropic-messages' },
      'claude-haiku-4-5',
    );
    expect(haiku.levels.length).toBeGreaterThan(0);
    expect(haiku.levels).not.toContain('off');
    expect(haiku.resolvesTo).toBe('off');

    expect(inServerThinking({ providerId: 'openai', api: 'openai-responses' }, 'gpt-4.1')).toEqual({
      levels: [],
    });
    expect(inServerThinking({ providerId: 'custom-gw' }, 'nonexistent-model-xyz')).toEqual({
      levels: [],
    });
  });

  test('stepModelContextWindow resolves matching model context window and returns undefined when missing', () => {
    const config = {
      providerId: 'anthropic-ultra',
      baseUrl: 'https://api.anthropic.com',
      api: 'anthropic-messages' as const,
      models: [
        { id: 'small-custom', name: 'Small Custom', contextWindow: 16_000 },
        { id: 'claude-sonnet-5-5', name: 'Sonnet 5.5' },
      ],
    };

    expect(stepModelContextWindow(config, 'claude-sonnet-5-5')).toBe(1_000_000);
    expect(stepModelContextWindow(config, 'small-custom')).toBe(16_000);
    expect(stepModelContextWindow(config, 'missing-model')).toBeUndefined();
  });

  test('stepProvider returns null when api, stream adapter, or baseUrl is missing for non-subscription providers', () => {
    expect(
      stepProvider({
        kind: 'api_key',
        providerId: 'custom-gw',
        baseUrl: 'https://custom.example.test/v1',
        models: [],
      }),
    ).toBeNull();

    expect(
      stepProvider({
        kind: 'api_key',
        providerId: 'custom-gw',
        api: 'unsupported-api' as never,
        baseUrl: 'https://custom.example.test/v1',
        models: [],
      }),
    ).toBeNull();

    expect(
      stepProvider({
        kind: 'api_key',
        providerId: 'custom-gw',
        api: 'openai-completions',
        models: [],
      }),
    ).toBeNull();
  });

  test('stepProvider distinguishes Codex subscriptions from custom baseUrl or other providers and omits empty compat', async () => {
    const subscription = stepProvider({
      kind: 'oauth',
      providerId: CODEX_PROVIDER_ID,
      authHeader: true,
      models: [{ id: 'unknown-codex-model', name: 'Unknown Codex' }],
    });
    expect(subscription).not.toBeNull();
    expect(subscription?.baseUrl).toBe(CODEX_BASE_URL);
    const [subModel] = chatModels(subscription);
    expect(subModel?.api).toBe(CODEX_API);
    expect(subModel?.reasoning).toBe(true);
    expect('compat' in (subModel ?? {})).toBe(false);
    expect(await subscription?.auth?.apiKey?.resolve(authInput('codex-tok'))).toEqual({
      auth: { apiKey: 'codex-tok' },
      source: 'cairn step token',
    });

    const explicitCodexUrl = stepProvider({
      kind: 'oauth',
      providerId: CODEX_PROVIDER_ID,
      baseUrl: CODEX_BASE_URL,
      models: [{ id: 'unknown-codex-model', name: 'Unknown Codex' }],
    });
    expect(chatModels(explicitCodexUrl)[0]?.reasoning).toBe(true);

    const customBaseCodex = stepProvider({
      kind: 'api_key',
      providerId: CODEX_PROVIDER_ID,
      baseUrl: 'https://custom-codex.example.test/v1',
      api: 'openai-completions',
      compat: { supportsStore: false },
      models: [{ id: 'unknown-codex-model', name: 'Unknown Codex' }],
    });
    expect(customBaseCodex?.baseUrl).toBe('https://custom-codex.example.test/v1');
    const [customCodexModel] = chatModels(customBaseCodex);
    expect(customCodexModel?.reasoning).toBe(false);
    expect(customCodexModel?.compat).toEqual({ supportsStore: false });

    const nonCodexSameUrl = stepProvider({
      kind: 'api_key',
      providerId: 'custom-gw',
      baseUrl: CODEX_BASE_URL,
      api: 'anthropic-messages',
      models: [
        { id: 'unknown-model', name: 'Unknown' },
        { id: 'claude-sonnet-5-5', name: 'Sonnet' },
      ],
    });
    const nonCodexModels = chatModels(nonCodexSameUrl);
    expect(nonCodexModels[0]?.reasoning).toBe(false);
    expect('compat' in (nonCodexModels[0] ?? {})).toBe(false);
    expect(nonCodexModels[1]?.reasoning).toBe(true);
    expect(nonCodexModels[1]?.compat).toBeDefined();
  });

  test('stepProvider resolves auth keys, keyless placeholder, and authHeader bearer headers', async () => {
    const bearerProvider = stepProvider(
      {
        kind: 'api_key',
        providerId: 'custom-bearer',
        api: 'openai-completions',
        baseUrl: 'https://custom.example.test/v1',
        authHeader: true,
        models: [{ id: 'm1', name: 'M1' }],
      },
      async () => 'resolved-secret',
    );
    expect(await bearerProvider?.auth?.apiKey?.resolve(authInput('ignored-cred'))).toEqual({
      auth: { headers: { Authorization: 'Bearer resolved-secret' } },
      source: 'cairn step token',
    });

    const keylessProvider = stepProvider(
      {
        kind: 'api_key',
        providerId: 'custom-keyless',
        api: 'openai-completions',
        baseUrl: 'https://custom.example.test/v1',
        models: [{ id: 'm1', name: 'M1' }],
      },
      () => null,
    );
    expect(await keylessProvider?.auth?.apiKey?.resolve(authInput())).toEqual({
      auth: { apiKey: 'cairn-keyless' },
      source: 'no key on the provider',
    });

    const credentialProvider = stepProvider({
      kind: 'api_key',
      providerId: 'custom-cred',
      api: 'openai-completions',
      baseUrl: 'https://custom.example.test/v1',
      models: [{ id: 'm1', name: 'M1' }],
    });
    expect(await credentialProvider?.auth?.apiKey?.resolve(authInput('cred-secret'))).toEqual({
      auth: { apiKey: 'cred-secret' },
      source: 'cairn step token',
    });
  });

  test('stepProvider injects OpenCode session headers only for OpenCode routing targets', async () => {
    const captured: Record<string, string>[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      captured.push(Object.fromEntries(new Headers(init?.headers).entries()));
      throw new Error('aborted-by-test');
    });

    try {
      const opencode = stepProvider({
        kind: 'api_key',
        providerId: 'opencode',
        api: 'openai-completions',
        baseUrl: 'https://opencode.ai/zen/v1',
        models: [{ id: 'gpt-4.1', name: 'GPT 4.1' }],
      });
      const openai = stepProvider({
        kind: 'api_key',
        providerId: 'openai',
        api: 'openai-completions',
        baseUrl: 'https://api.openai.com/v1',
        models: [{ id: 'gpt-4.1', name: 'GPT 4.1' }],
      });

      const [ocModel] = chatModels(opencode);
      const [oaModel] = chatModels(openai);
      const ctx = normalizeContext({
        messages: [{ role: 'user', content: 'hi', timestamp: 1 }],
      });

      if (opencode && ocModel) {
        await opencode
          .stream(ocModel, ctx, { apiKey: 'sk-test', sessionId: 'sess-abc' })
          .result()
          .catch(() => {});
        await opencode
          .streamSimple(ocModel, ctx, { apiKey: 'sk-test', sessionId: 'sess-def' })
          .result()
          .catch(() => {});
      }
      if (openai && oaModel) {
        await openai
          .stream(oaModel, ctx, { apiKey: 'sk-test', sessionId: 'sess-ghi' })
          .result()
          .catch(() => {});
      }
    } finally {
      fetchSpy.mockRestore();
    }

    expect(captured).toHaveLength(3);
    expect(captured[0]?.['x-opencode-session']).toBe('sess-abc');
    expect(captured[1]?.['x-opencode-session']).toBe('sess-def');
    expect(captured[2]?.['x-opencode-session']).toBeUndefined();
  });
});
