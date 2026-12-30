import { type Api, getSupportedThinkingLevels, type Model } from '@earendil-works/pi-ai';
import {
  type BuiltinProvider,
  builtinProviders,
  getBuiltinModels,
  getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all';
import type { PiCatalogSource } from './pi-catalog.js';
import {
  derivePresetDefaults,
  type PresetCatalog,
  type PresetCatalogModel,
  type ProviderPresetDefaults,
} from './provider-presets.js';
import { distinctThinkingLevels, type ThinkingLevel } from './thinking-levels.js';

function toPresetCatalogModel(model: Model<Api>): PresetCatalogModel {
  return {
    id: model.id,
    name: model.name,
    api: model.api,
    baseUrl: model.baseUrl,
    type: model.type,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    input: model.input ? [...model.input] : undefined,
    cost: model.cost,
  };
}

function loadDynamicChatProviders(): BuiltinProvider[] {
  const registeredIds = new Set(builtinProviders().map((provider) => provider.id));
  return getBuiltinProviders().filter(
    (id) => registeredIds.has(id) && getBuiltinModels(id).length > 0,
  );
}

/** Built-in pi-ai providers that expose at least one chat model (excludes classifier-only providers). */
export const DYNAMIC_CHAT_PROVIDERS: readonly BuiltinProvider[] = loadDynamicChatProviders();

const DYNAMIC_CHAT_PROVIDER_SET = new Set<string>(DYNAMIC_CHAT_PROVIDERS);

export function isDynamicBuiltinProvider(providerId: string): providerId is BuiltinProvider {
  return DYNAMIC_CHAT_PROVIDER_SET.has(providerId);
}

export function getDynamicBuiltinModels(providerId: string): Model<Api>[] {
  return isDynamicBuiltinProvider(providerId) ? getBuiltinModels(providerId) : [];
}

/**
 * Supported thinking levels for a pi-ai chat model.
 * `xhigh` and `max` are opted-in explicitly via `model.thinkingLevelMap` in `getSupportedThinkingLevels`.
 */
export function getModelThinkingLevels(model: Model<Api>): ThinkingLevel[] {
  if (model.reasoning !== true) return [];
  return distinctThinkingLevels(getSupportedThinkingLevels(model), model.thinkingLevelMap ?? {});
}

export const DYNAMIC_PI_CATALOG: PiCatalogSource<Model<Api>> = {
  builtinProviders: DYNAMIC_CHAT_PROVIDERS,
  modelsOf: getDynamicBuiltinModels,
};

export const DYNAMIC_PROVIDER_CATALOGS: readonly PresetCatalog[] = DYNAMIC_CHAT_PROVIDERS.map(
  (provider) => ({
    provider,
    models: getBuiltinModels(provider).map(toPresetCatalogModel),
  }),
);

export const PROVIDER_PRESET_DEFAULTS: Readonly<Record<string, ProviderPresetDefaults>> =
  derivePresetDefaults(DYNAMIC_PROVIDER_CATALOGS);
