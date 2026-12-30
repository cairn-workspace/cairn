/**
 * Runtime-neutral provider catalog helpers.
 *
 * Previously these lived in the pi Coordinator runtime provider module, which
 * forced ordinary provider/routing/cost services to reverse-depend on that
 * runtime. Only the pi-ai SDK is used here (the model client), not the pi
 * harness, so these helpers survive its removal.
 */
import { randomUUID } from 'node:crypto';
import {
  distinctThinkingLevels,
  findCatalogModel,
  findCatalogModelCost,
  isDeprecatedPresetModel,
  type ModelCostRates,
  type PiCatalogSource,
  type ProviderConfig,
  type ProviderModel,
  piCatalogProviderId,
  resolveModelFieldDefaults,
  resolveModelInput,
  type ThinkingLevel,
} from '@cairn/shared';
import {
  type AnthropicMessagesCompat,
  type Api,
  getOpenCodeSessionHeaders,
  type Model,
  type Provider,
  type ProviderStreams,
} from '@earendil-works/pi-ai';
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy';
import { openAICodexResponsesApi } from '@earendil-works/pi-ai/api/openai-codex-responses.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy';
import {
  clampThinkingLevel,
  createProvider,
  getSupportedThinkingLevels,
} from '@earendil-works/pi-ai/models';
import {
  type BuiltinProvider,
  getBuiltinModels,
  getBuiltinProviders,
} from '@earendil-works/pi-ai/providers/all';
import {
  CODEX_API,
  CODEX_BASE_URL,
  CODEX_PROVIDER_ID,
} from '../../services/coordinator/codex-login.js';

const STREAMS: Record<string, () => ProviderStreams> = {
  'anthropic-messages': anthropicMessagesApi,
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
  'openai-codex-responses': openAICodexResponsesApi,
};

export const DEFAULT_CONTEXT_WINDOW = 200_000;
const DEFAULT_MAX_TOKENS = 8_192;
export const MAX_OUTPUT_TOKENS_PER_REQUEST = 32_000;
const KEYLESS_PLACEHOLDER = 'cairn-keyless';

export function isBuiltinProvider(providerId: string): providerId is BuiltinProvider {
  const builtin: readonly string[] = getBuiltinProviders();
  return builtin.includes(providerId);
}

export function builtinModelIds(providerId: string): ReadonlySet<string> {
  const catalogId = piCatalogProviderId(providerId);
  if (!isBuiltinProvider(catalogId)) return new Set();
  return new Set(
    getBuiltinModels(catalogId)
      .map((model) => model.id)
      .filter((id) => !isDeprecatedPresetModel(providerId, id)),
  );
}

export function catalogContextWindow(providerId: string, modelId: string): number {
  const catalogId = piCatalogProviderId(providerId);
  if (isBuiltinProvider(catalogId)) {
    const exact = getBuiltinModels(catalogId).find((model) => model.id === modelId)?.contextWindow;
    if (exact !== undefined) return exact;
  }
  return (
    findCatalogModel(CATALOG, { providerId, modelId })?.contextWindow ?? DEFAULT_CONTEXT_WINDOW
  );
}

const CATALOG: PiCatalogSource<Model<Api>> = {
  get builtinProviders() {
    return getBuiltinProviders();
  },
  modelsOf: (id) => (isBuiltinProvider(id) ? getBuiltinModels(id) : []),
};

function catalogModel(
  providerId: string,
  modelId: string,
  subscription: boolean,
  api?: string,
): Model<Api> | undefined {
  return findCatalogModel(CATALOG, {
    providerId,
    modelId,
    api,
    catalogId: subscription ? CODEX_PROVIDER_ID : piCatalogProviderId(providerId),
  });
}

export function catalogModelCost(
  providerId: string,
  modelId: string,
  api?: string,
): ModelCostRates | undefined {
  return findCatalogModelCost(CATALOG, providerId, modelId, api);
}

export interface CatalogModelMetadata {
  readonly contextWindow: number;
  readonly maxTokens: number;
  readonly reasoning: boolean;
  readonly input: readonly ('text' | 'image')[];
  readonly cost?: ModelCostRates;
  readonly deprecated: boolean;
}

export function catalogModelMetadata(
  providerId: string,
  modelId: string,
  api?: string,
): CatalogModelMetadata | null {
  const entry = findCatalogModel(CATALOG, {
    providerId,
    modelId,
    api,
    catalogId: piCatalogProviderId(providerId),
  });
  if (entry === undefined) return null;
  const cost = findCatalogModelCost(CATALOG, providerId, modelId, api);
  const input =
    Array.isArray(entry.input) && entry.input.length > 0
      ? entry.input.filter((item): item is 'text' | 'image' => item === 'text' || item === 'image')
      : [];
  return {
    contextWindow: entry.contextWindow,
    maxTokens: entry.maxTokens,
    reasoning: entry.reasoning === true,
    input: input.length > 0 ? input : ['text'],
    ...(cost !== undefined ? { cost } : {}),
    deprecated: isDeprecatedPresetModel(providerId, modelId),
  };
}

function isCodexSubscription(config: Pick<ProviderConfig, 'providerId' | 'baseUrl'>): boolean {
  return (
    config.providerId === CODEX_PROVIDER_ID &&
    (!config.baseUrl || config.baseUrl === CODEX_BASE_URL)
  );
}

function catalogThinkingLevels(entry: Model<Api> | undefined): ThinkingLevel[] {
  if (entry?.reasoning !== true) return [];
  return distinctThinkingLevels(getSupportedThinkingLevels(entry), entry.thinkingLevelMap ?? {});
}

const RUNNER_DEFAULT_THINKING: ThinkingLevel = 'medium';

export interface ThinkingChoice {
  levels: ThinkingLevel[];
  resolvesTo?: ThinkingLevel;
}

export function piThinking(
  provider: Pick<ProviderConfig, 'providerId' | 'api' | 'baseUrl'>,
  modelId: string,
): ThinkingChoice {
  const subscription = isCodexSubscription(provider);
  const entry = catalogModel(
    provider.providerId,
    modelId,
    subscription,
    subscription ? CODEX_API : (provider.api ?? 'openai-completions'),
  );
  const levels = catalogThinkingLevels(entry);
  if (entry === undefined || levels.length === 0) return { levels };
  return { levels, resolvesTo: clampThinkingLevel(entry, RUNNER_DEFAULT_THINKING) };
}

// pi-ai never sends an explicit effort for an anthropic-messages model without
// supportsMidConvoEffort, so the provider default is unknowable here; with the
// flag the reply markers carry `options.effort ?? 'high'`.
function inServerNoChoiceDefault(entry: Model<Api>): ThinkingLevel | undefined {
  return entry.api === 'anthropic-messages' &&
    (entry.compat as AnthropicMessagesCompat | undefined)?.supportsMidConvoEffort === true
    ? 'high'
    : undefined;
}

export function inServerThinking(
  config: Pick<ProviderConfig, 'providerId' | 'baseUrl' | 'api'>,
  modelId: string,
): ThinkingChoice {
  const subscription = isCodexSubscription(config);
  const api = subscription ? CODEX_API : config.api;
  const entry = catalogModel(config.providerId, modelId, subscription, api);
  const levels = catalogThinkingLevels(entry).filter((level) => level !== 'off');
  if (entry === undefined || levels.length === 0) return { levels };
  if (entry.thinkingLevelMap?.off === null) {
    const resolvesTo = inServerNoChoiceDefault(entry);
    return resolvesTo === undefined ? { levels } : { levels, resolvesTo };
  }
  return { levels, resolvesTo: 'off' };
}

export type KeyResolver = () => string | null | Promise<string | null>;

function withOpenCodeRouting(
  streams: ProviderStreams,
  target: { provider: string; baseUrl: string },
): ProviderStreams {
  if (getOpenCodeSessionHeaders(target, 'routing-check') === undefined) return streams;
  const routed = <O extends { sessionId?: string; headers?: Record<string, string | null> }>(
    options: O | undefined,
  ): O =>
    ({
      ...options,
      headers: {
        ...getOpenCodeSessionHeaders(target, options?.sessionId ?? randomUUID()),
        ...options?.headers,
      },
    }) as O;
  return {
    ...streams,
    stream: (model, context, options) => streams.stream(model, context, routed(options)),
    streamSimple: (model, context, options) =>
      streams.streamSimple(model, context, routed(options)),
  };
}

type StepModelSource = Pick<ProviderConfig, 'providerId' | 'baseUrl' | 'api'>;

function stepModelFields(config: StepModelSource, model: ProviderModel) {
  const subscription = isCodexSubscription(config);
  const entry = catalogModel(
    config.providerId,
    model.id,
    subscription,
    subscription ? CODEX_API : config.api,
  );
  const resolved = resolveModelFieldDefaults(model, entry, {
    contextWindow: DEFAULT_CONTEXT_WINDOW,
    maxTokens: DEFAULT_MAX_TOKENS,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  const maxTokens = model.maxTokens ?? Math.min(resolved.maxTokens, MAX_OUTPUT_TOKENS_PER_REQUEST);
  return { entry, resolved: { ...resolved, maxTokens } };
}

export function stepModelContextWindow(
  config: StepModelSource & { models: readonly ProviderModel[] },
  modelId: string,
): number | undefined {
  const model = config.models.find((m) => m.id === modelId);
  return model === undefined ? undefined : stepModelFields(config, model).resolved.contextWindow;
}

export function resolvePiModelDefinition(
  config: StepModelSource & { compat?: Record<string, unknown> },
  model: ProviderModel,
): Record<string, unknown> {
  const subscription = isCodexSubscription(config);
  const { entry, resolved } = stepModelFields(config, model);
  const compat = {
    ...(entry?.compat as Record<string, unknown> | undefined),
    ...(config.compat ?? {}),
  };
  return {
    id: model.id,
    name: model.name ?? model.id,
    input: model.input ?? entry?.input ?? resolveModelInput(model),
    reasoning: subscription || entry?.reasoning === true,
    ...(entry?.thinkingLevelMap !== undefined ? { thinkingLevelMap: entry.thinkingLevelMap } : {}),
    ...(entry?.inputLimits !== undefined ? { inputLimits: entry.inputLimits } : {}),
    ...(entry?.promptCache !== undefined ? { promptCache: entry.promptCache } : {}),
    contextWindow: resolved.contextWindow,
    maxTokens: resolved.maxTokens,
    cost: resolved.cost,
    ...(Object.keys(compat).length > 0 ? { compat } : {}),
  };
}

export function stepProvider(config: ProviderConfig, resolveKey?: KeyResolver): Provider | null {
  const subscription = isCodexSubscription(config);
  const api = subscription ? CODEX_API : config.api;
  const streams = api === undefined ? undefined : STREAMS[api];
  const baseUrl = subscription ? CODEX_BASE_URL : config.baseUrl;
  if (api === undefined || streams === undefined || baseUrl === undefined) return null;
  const models: Model<Api>[] = (config.models ?? []).map((m) => {
    const { entry, resolved } = stepModelFields(config, m);
    const compat = {
      ...(entry?.compat as Record<string, unknown> | undefined),
      ...(config.compat ?? {}),
    };
    return {
      id: m.id,
      name: m.name,
      api,
      provider: config.providerId,
      baseUrl,
      input: resolveModelInput(m),
      cost: resolved.cost,
      reasoning: subscription || entry?.reasoning === true,
      thinkingLevelMap: entry?.thinkingLevelMap,
      contextWindow: resolved.contextWindow,
      maxTokens: resolved.maxTokens,
      ...(Object.keys(compat).length === 0 ? {} : { compat: compat as Model<Api>['compat'] }),
    };
  });
  return createProvider({
    id: config.providerId,
    name: config.label ?? config.providerId,
    baseUrl,
    auth: {
      apiKey: {
        name: `${config.providerId} key from the claimed Coordinator step`,
        resolve: async ({ credential }) => {
          const key = resolveKey === undefined ? credential?.key : await resolveKey();
          const resolvedKey = key || KEYLESS_PLACEHOLDER;
          return {
            auth:
              config.authHeader && !subscription
                ? { headers: { Authorization: `Bearer ${resolvedKey}` } }
                : { apiKey: resolvedKey },
            source: key ? 'cairn step token' : 'no key on the provider',
          };
        },
      },
    },
    models,
    api: { [api]: withOpenCodeRouting(streams(), { provider: config.providerId, baseUrl }) },
  });
}
