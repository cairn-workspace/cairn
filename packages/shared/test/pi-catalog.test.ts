import { describe, expect, it } from 'vitest';
import {
  type CatalogModelLike,
  findCatalogModel,
  findCatalogModelCost,
  orderedCostProviders,
  type PiCatalogSource,
  resolveModelFieldDefaults,
  toModelCostRates,
} from '../src/models/pi-catalog.js';

function makeSource(map: Record<string, readonly CatalogModelLike[]>): PiCatalogSource {
  return {
    builtinProviders: Object.keys(map),
    modelsOf: (id) => map[id] ?? [],
  };
}

const costA = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 };
const costB = { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 };

describe('pi-catalog', () => {
  it('orders canonical providers first, then non-aggregators, then aggregators without duplicates', () => {
    const ordered = orderedCostProviders([
      'openrouter',
      'custom-direct',
      'openai',
      'anthropic',
      'openai',
      'vercel-ai-gateway',
    ]);
    expect(ordered).toEqual([
      'anthropic',
      'openai',
      'custom-direct',
      'openrouter',
      'vercel-ai-gateway',
    ]);
  });

  it('clones ModelCostRates cleanly via toModelCostRates', () => {
    expect(toModelCostRates(undefined)).toBeUndefined();
    expect(toModelCostRates({})).toBeUndefined();
    const cloned = toModelCostRates({ cost: costA });
    expect(cloned).toEqual(costA);
    expect(cloned).not.toBe(costA);
  });

  it('finds catalog models by direct builtin provider, fallback exact id, stripped id, api, and filter', () => {
    const source = makeSource({
      anthropic: [
        { id: 'claude-4', api: 'anthropic-messages', reasoning: false },
        { id: 'claude-4', api: 'openai-completions', reasoning: true },
        { id: 'claude-opus', api: 'anthropic-messages', reasoning: true },
      ],
      openai: [{ id: 'vendor/gpt-5', api: 'openai-responses', reasoning: true }],
    });

    expect(
      findCatalogModel(source, {
        providerId: 'anthropic',
        modelId: 'claude-4',
        api: 'openai-completions',
      }),
    ).toEqual({ id: 'claude-4', api: 'openai-completions', reasoning: true });

    expect(
      findCatalogModel(source, {
        providerId: 'anthropic',
        modelId: 'claude-4',
        filter: (m) => m.reasoning === true,
      }),
    ).toEqual({ id: 'claude-4', api: 'openai-completions', reasoning: true });

    expect(
      findCatalogModel(source, {
        providerId: 'custom-proxy',
        modelId: 'claude-4',
        api: 'anthropic-messages',
      }),
    ).toEqual({ id: 'claude-4', api: 'anthropic-messages', reasoning: false });

    expect(
      findCatalogModel(source, {
        providerId: 'custom-proxy',
        modelId: 'org/claude-opus',
        api: 'anthropic-messages',
      }),
    ).toEqual({ id: 'claude-opus', api: 'anthropic-messages', reasoning: true });

    expect(
      findCatalogModel(source, {
        providerId: 'custom-proxy',
        modelId: 'other/gpt-5',
        api: 'openai-responses',
      }),
    ).toEqual({ id: 'vendor/gpt-5', api: 'openai-responses', reasoning: true });

    expect(
      findCatalogModel(source, {
        providerId: 'custom-proxy',
        modelId: 'unknown-bare-model',
      }),
    ).toBeUndefined();
  });

  it('resolves catalog model cost with direct provider preference, api match, and stripped fallback', () => {
    const source = makeSource({
      openrouter: [{ id: 'gpt-5', api: 'openai-completions', cost: costB }],
      openai: [
        { id: 'gpt-5', api: 'openai-completions', cost: costB },
        { id: 'gpt-5', api: 'openai-responses', cost: costA },
        { id: 'no-cost', api: 'openai-responses' },
      ],
    });

    expect(findCatalogModelCost(source, 'openai', 'gpt-5', 'openai-responses')).toEqual(costA);
    expect(findCatalogModelCost(source, 'openai', 'gpt-5', 'missing-api')).toEqual(costB);
    expect(findCatalogModelCost(source, 'custom', 'openai/gpt-5', 'openai-responses')).toEqual(
      costA,
    );
    expect(findCatalogModelCost(source, 'custom', 'openai/gpt-5', 'missing-api')).toEqual(costB);
    expect(findCatalogModelCost(source, 'custom', 'openai/gpt-5')).toEqual(costB);
    expect(findCatalogModelCost(source, 'openai', 'no-cost')).toBeUndefined();
    expect(findCatalogModelCost(source, 'custom', 'trailing/')).toBeUndefined();
  });

  it('resolves model field defaults with declared > entry > defaults precedence and clones entry.input', () => {
    const entryInput: readonly ('text' | 'image')[] = ['text', 'image'];
    const defaults = {
      contextWindow: 128_000,
      maxTokens: 4_096,
      cost: costB,
      input: ['text'] as ('text' | 'image')[],
    };

    const fromEntry = resolveModelFieldDefaults(
      {},
      {
        id: 'm',
        api: 'a',
        cost: costA,
        contextWindow: 200_000,
        maxTokens: 8_192,
        input: entryInput,
      },
      defaults,
    );
    expect(fromEntry).toEqual({
      cost: costA,
      contextWindow: 200_000,
      maxTokens: 8_192,
      input: ['text', 'image'],
    });
    expect(fromEntry.input).not.toBe(entryInput);

    const fromDefaults = resolveModelFieldDefaults({}, undefined, defaults);
    expect(fromDefaults).toEqual(defaults);

    const fromDeclared = resolveModelFieldDefaults(
      { cost: costA, contextWindow: 64_000, maxTokens: 2_048, input: ['image'] },
      { id: 'm', api: 'a', cost: costB, contextWindow: 200_000, maxTokens: 8_192, input: ['text'] },
      defaults,
    );
    expect(fromDeclared).toEqual({
      cost: costA,
      contextWindow: 64_000,
      maxTokens: 2_048,
      input: ['image'],
    });
  });
});
