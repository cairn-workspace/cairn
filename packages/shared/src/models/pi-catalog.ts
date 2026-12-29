import type { ModelCostRates, ProviderModel } from './provider.js';
import {
  AGGREGATOR_PRESET_IDS,
  piCatalogFallbackOrder,
  piCatalogProviderId,
  strippedCatalogModelId,
} from './provider-presets.js';

export interface CatalogModelLike {
  id: string;
  api: string;
  reasoning?: boolean;
  thinkingLevelMap?: unknown;
  compat?: unknown;
  cost?: ModelCostRates;
  contextWindow?: number;
  maxTokens?: number;
  input?: readonly ('text' | 'image')[];
}

export interface PiCatalogSource<T extends CatalogModelLike = CatalogModelLike> {
  builtinProviders: readonly string[];
  modelsOf(providerId: string): readonly T[];
}

export const CANONICAL_COST_PROVIDERS: readonly string[] = [
  'anthropic',
  'openai',
  'openai-codex',
  'google',
  'deepseek',
  'xai',
  'minimax',
  'minimax-cn',
  'moonshotai',
  'moonshotai-cn',
  'kimi-coding',
  'zai',
  'zai-coding-cn',
  'xiaomi',
  'ant-ling',
];

function findInProviders<T extends CatalogModelLike>(
  source: PiCatalogSource<T>,
  providers: readonly string[],
  api: string | undefined,
  predicate: (model: T) => boolean,
): T | undefined {
  for (const id of providers) {
    if (!source.builtinProviders.includes(id)) continue;
    const hit = source
      .modelsOf(id)
      .find((model) => (api === undefined || model.api === api) && predicate(model));
    if (hit !== undefined) return hit;
  }
  return undefined;
}

export function findCatalogModel<T extends CatalogModelLike>(
  source: PiCatalogSource<T>,
  query: {
    providerId: string;
    modelId: string;
    api?: string;
    catalogId?: string;
    filter?: (model: T) => boolean;
  },
): T | undefined {
  const catalogId = query.catalogId ?? piCatalogProviderId(query.providerId);
  const matches = (model: T) => query.filter === undefined || query.filter(model);
  if (source.builtinProviders.includes(catalogId)) {
    return source
      .modelsOf(catalogId)
      .find(
        (model) =>
          model.id === query.modelId &&
          (query.api === undefined || model.api === query.api) &&
          matches(model),
      );
  }
  const providers = piCatalogFallbackOrder(source.builtinProviders, query.api);
  const exact = findInProviders(
    source,
    providers,
    query.api,
    (model) => model.id === query.modelId && matches(model),
  );
  if (exact !== undefined) return exact;
  const bare = strippedCatalogModelId(query.modelId);
  if (bare === undefined) return undefined;
  return findInProviders(
    source,
    providers,
    query.api,
    (model) => (model.id === bare || strippedCatalogModelId(model.id) === bare) && matches(model),
  );
}

export function orderedCostProviders(builtinProviders: readonly string[]): string[] {
  const builtinSet = new Set(builtinProviders);
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (id: string) => {
    if (!seen.has(id) && builtinSet.has(id)) {
      seen.add(id);
      out.push(id);
    }
  };
  for (const id of CANONICAL_COST_PROVIDERS) push(id);
  for (const id of builtinProviders) {
    if (!AGGREGATOR_PRESET_IDS.includes(id)) push(id);
  }
  for (const id of builtinProviders) push(id);
  return out;
}

export function toModelCostRates(
  entry: { cost?: ModelCostRates } | undefined,
): ModelCostRates | undefined {
  if (entry?.cost === undefined) return undefined;
  return {
    input: entry.cost.input,
    output: entry.cost.output,
    cacheRead: entry.cost.cacheRead,
    cacheWrite: entry.cost.cacheWrite,
  };
}

export function findCatalogModelCost<T extends CatalogModelLike>(
  source: PiCatalogSource<T>,
  providerId: string,
  modelId: string,
  api?: string,
): ModelCostRates | undefined {
  const catalogId = piCatalogProviderId(providerId);
  if (source.builtinProviders.includes(catalogId)) {
    const models = source.modelsOf(catalogId);
    const exact =
      (api !== undefined ? models.find((m) => m.id === modelId && m.api === api) : undefined) ??
      models.find((m) => m.id === modelId);
    const rates = toModelCostRates(exact);
    if (rates !== undefined) return rates;
  }
  const stripped = modelId.includes('/') ? modelId.split('/').at(-1) : undefined;
  const candidates = stripped !== undefined && stripped !== '' ? [modelId, stripped] : [modelId];
  const providers = orderedCostProviders(source.builtinProviders);
  for (const id of candidates) {
    if (api !== undefined) {
      for (const p of providers) {
        const rates = toModelCostRates(
          source.modelsOf(p).find((m) => m.id === id && m.api === api),
        );
        if (rates !== undefined) return rates;
      }
    }
    for (const p of providers) {
      const rates = toModelCostRates(source.modelsOf(p).find((m) => m.id === id));
      if (rates !== undefined) return rates;
    }
  }
  return undefined;
}

export function resolveModelFieldDefaults(
  declared: Pick<ProviderModel, 'cost' | 'contextWindow' | 'maxTokens' | 'input'>,
  entry: CatalogModelLike | undefined,
  defaults: {
    contextWindow: number;
    maxTokens: number;
    cost: ModelCostRates;
    input?: ('text' | 'image')[];
  },
): {
  cost: ModelCostRates;
  contextWindow: number;
  maxTokens: number;
  input: ('text' | 'image')[] | undefined;
} {
  return {
    cost: declared.cost ?? entry?.cost ?? defaults.cost,
    contextWindow: declared.contextWindow ?? entry?.contextWindow ?? defaults.contextWindow,
    maxTokens: declared.maxTokens ?? entry?.maxTokens ?? defaults.maxTokens,
    input: declared.input ?? (entry?.input !== undefined ? [...entry.input] : defaults.input),
  };
}
