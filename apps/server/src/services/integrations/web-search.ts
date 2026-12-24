import {
  type SecretBox,
  WEB_SEARCH_CONFIG_SECRET,
  WEB_SEARCH_DEFAULT_ORDER,
  WEB_SEARCH_PROVIDER_META,
  WEB_SEARCH_PROVIDERS,
  WEB_SEARCH_SECRET_NAMES,
  type WebProvider,
  type WebSearchConfigResponse,
  type WebSearchProviderStatus,
  type WebSearchRequest,
  type WebSearchTestBody,
  type WebSearchTestResponse,
  type WebSearchUpdateBody,
  type WebToolOutput,
  webProviderSchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { secret } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { createSecret, deleteSecret, updateSecret } from './secrets.js';
import {
  normalizeProviderBaseUrl,
  runProviderSearch,
  sanitizeProviderError,
} from './web-search-providers.js';

export interface WebSearchDeps {
  readonly db: Db;
  readonly box: SecretBox;
  readonly fetchImpl?: typeof fetch;
}

interface StoredEngineSettings {
  enabled?: boolean;
  baseUrl?: string | null;
}

interface StoredWebSearchPolicy {
  primaryProvider: WebProvider | null;
  fallbackOrder: WebProvider[];
  engines: Partial<Record<WebProvider, StoredEngineSettings>>;
}

function readTeamSecretRow(db: Db, teamId: string, name: string) {
  return db
    .select({ id: secret.id, valueCipher: secret.valueCipher })
    .from(secret)
    .where(and(eq(secret.teamId, teamId), eq(secret.name, name), isNull(secret.projectId)))
    .get();
}

function readTeamSecretValue(
  deps: Pick<WebSearchDeps, 'db' | 'box'>,
  teamId: string,
  name: string,
): string | null {
  const row = readTeamSecretRow(deps.db, teamId, name);
  if (row?.valueCipher == null) return null;
  try {
    const value = deps.box.open(row.valueCipher).trim();
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

function upsertTeamSecret(
  deps: Pick<WebSearchDeps, 'db' | 'box'>,
  teamId: string,
  name: string,
  value: string,
  description: string,
): void {
  const row = readTeamSecretRow(deps.db, teamId, name);
  if (row === undefined) {
    createSecret(deps, { teamId, name, description, value });
    return;
  }
  updateSecret(deps, teamId, row.id, { value });
}

function removeTeamSecret(
  deps: Pick<WebSearchDeps, 'db' | 'box'>,
  teamId: string,
  name: string,
): void {
  const row = readTeamSecretRow(deps.db, teamId, name);
  if (row !== undefined) deleteSecret(deps, teamId, row.id);
}

function normalizeFallbackOrder(input: readonly WebProvider[] | undefined): WebProvider[] {
  const seen = new Set<WebProvider>();
  const ordered: WebProvider[] = [];
  for (const p of input ?? []) {
    if (webProviderSchema.safeParse(p).success && !seen.has(p)) {
      seen.add(p);
      ordered.push(p);
    }
  }
  for (const p of WEB_SEARCH_DEFAULT_ORDER) {
    if (!seen.has(p)) {
      seen.add(p);
      ordered.push(p);
    }
  }
  return ordered;
}

function readStoredPolicy(
  deps: Pick<WebSearchDeps, 'db' | 'box'>,
  teamId: string,
): StoredWebSearchPolicy {
  const raw = readTeamSecretValue(deps, teamId, WEB_SEARCH_CONFIG_SECRET);
  if (raw === null) {
    return {
      primaryProvider: null,
      fallbackOrder: [...WEB_SEARCH_DEFAULT_ORDER],
      engines: {},
    };
  }
  try {
    const parsed = JSON.parse(raw) as Partial<StoredWebSearchPolicy>;
    const primary = webProviderSchema.safeParse(parsed.primaryProvider).success
      ? (parsed.primaryProvider as WebProvider)
      : null;
    return {
      primaryProvider: primary,
      fallbackOrder: normalizeFallbackOrder(parsed.fallbackOrder),
      engines: parsed.engines ?? {},
    };
  } catch {
    return {
      primaryProvider: null,
      fallbackOrder: [...WEB_SEARCH_DEFAULT_ORDER],
      engines: {},
    };
  }
}

function isEngineConfigured(
  provider: WebProvider,
  hasApiKey: boolean,
  baseUrl: string | null,
): boolean {
  const meta = WEB_SEARCH_PROVIDER_META[provider];
  if (meta.requiresBaseUrl) return baseUrl !== null && baseUrl.length > 0;
  return !meta.requiresApiKey || hasApiKey;
}

export function readWebSearchConfig(
  deps: Pick<WebSearchDeps, 'db' | 'box'>,
  teamId: string,
): WebSearchConfigResponse {
  const policy = readStoredPolicy(deps, teamId);
  const providers: WebSearchProviderStatus[] = WEB_SEARCH_PROVIDERS.map((provider) => {
    const meta = WEB_SEARCH_PROVIDER_META[provider];
    const hasApiKey = readTeamSecretValue(deps, teamId, meta.secretName) !== null;
    const engine = policy.engines[provider];
    const baseUrl = engine?.baseUrl ?? null;
    const configured = isEngineConfigured(provider, hasApiKey, baseUrl);
    return {
      provider,
      label: meta.label,
      secretName: meta.secretName,
      configured,
      hasApiKey,
      enabled: engine?.enabled ?? true,
      requiresApiKey: meta.requiresApiKey,
      requiresBaseUrl: meta.requiresBaseUrl,
      baseUrl,
    };
  });
  return {
    primaryProvider: policy.primaryProvider,
    fallbackOrder: policy.fallbackOrder,
    providers,
  };
}

export function saveWebSearchConfig(
  deps: Pick<WebSearchDeps, 'db' | 'box'>,
  teamId: string,
  input: WebSearchUpdateBody,
): WebSearchConfigResponse {
  const policy = readStoredPolicy(deps, teamId);
  if (input.primaryProvider !== undefined) {
    policy.primaryProvider = input.primaryProvider;
  }
  if (input.fallbackOrder !== undefined) {
    policy.fallbackOrder = normalizeFallbackOrder(input.fallbackOrder);
  }
  if (input.engines !== undefined) {
    for (const [key, patch] of Object.entries(input.engines)) {
      if (patch === undefined) continue;
      const parsed = webProviderSchema.safeParse(key);
      if (!parsed.success) continue;
      const provider = parsed.data;
      const secretName = WEB_SEARCH_SECRET_NAMES[provider];
      const nextEngine: StoredEngineSettings = { ...(policy.engines[provider] ?? {}) };
      if (patch.enabled !== undefined) nextEngine.enabled = patch.enabled;
      if (patch.baseUrl !== undefined) {
        nextEngine.baseUrl = normalizeProviderBaseUrl(provider, patch.baseUrl);
      }
      if (patch.clearApiKey === true) {
        removeTeamSecret(deps, teamId, secretName);
      } else if (typeof patch.apiKey === 'string' && patch.apiKey.trim().length > 0) {
        upsertTeamSecret(
          deps,
          teamId,
          secretName,
          patch.apiKey.trim(),
          `Web search API key for ${WEB_SEARCH_PROVIDER_META[provider].label}`,
        );
      }
      policy.engines[provider] = nextEngine;
    }
  }
  upsertTeamSecret(
    deps,
    teamId,
    WEB_SEARCH_CONFIG_SECRET,
    JSON.stringify(policy),
    'Built-in web search routing policy and engine endpoints',
  );
  return readWebSearchConfig(deps, teamId);
}

function resolveCandidateOrder(
  config: WebSearchConfigResponse,
  preferred?: WebProvider,
): WebProvider[] {
  const statusByProvider = new Map(config.providers.map((p) => [p.provider, p]));
  const rawOrder: WebProvider[] = [];
  if (preferred !== undefined) rawOrder.push(preferred);
  if (config.primaryProvider !== null) rawOrder.push(config.primaryProvider);
  rawOrder.push(...config.fallbackOrder);
  const seen = new Set<WebProvider>();
  const candidates: WebProvider[] = [];
  for (const provider of rawOrder) {
    if (seen.has(provider)) continue;
    seen.add(provider);
    const status = statusByProvider.get(provider);
    if (status?.configured === true && status.enabled) {
      candidates.push(provider);
    }
  }
  return candidates;
}

export async function executeWebSearch(
  deps: WebSearchDeps,
  teamId: string,
  request: WebSearchRequest,
  signal?: AbortSignal,
): Promise<WebToolOutput> {
  const config = readWebSearchConfig(deps, teamId);
  const candidates = resolveCandidateOrder(config, request.provider);
  if (candidates.length === 0) {
    throw new HttpError(
      400,
      'No web search engine is configured and enabled; add an API key or SearXNG URL in Web Search settings.',
    );
  }
  const fetchImpl = deps.fetchImpl ?? fetch;
  const statusByProvider = new Map(config.providers.map((p) => [p.provider, p]));
  const attemptedProviders: WebProvider[] = [];
  const errors: string[] = [];

  for (const provider of candidates) {
    attemptedProviders.push(provider);
    const apiKey = readTeamSecretValue(deps, teamId, WEB_SEARCH_SECRET_NAMES[provider]);
    const baseUrl = statusByProvider.get(provider)?.baseUrl ?? null;
    try {
      const { results, truncated } = await runProviderSearch({
        provider,
        query: request.query,
        maxResults: request.maxResults,
        apiKey,
        baseUrl,
        fetchImpl,
        ...(signal !== undefined ? { signal } : {}),
      });
      return {
        provider,
        results,
        truncated,
        fallbackUsed: attemptedProviders.length > 1,
        attemptedProviders,
      };
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      errors.push(`${provider}: ${sanitizeProviderError(raw, apiKey)}`);
    }
  }
  throw new HttpError(502, `All web search providers failed (${errors.join('; ')})`);
}

export async function testWebSearchConnection(
  deps: WebSearchDeps,
  teamId: string,
  input: WebSearchTestBody,
): Promise<WebSearchTestResponse> {
  const started = Date.now();
  const config = readWebSearchConfig(deps, teamId);
  const existing = config.providers.find((p) => p.provider === input.provider);
  const savedKey = readTeamSecretValue(deps, teamId, WEB_SEARCH_SECRET_NAMES[input.provider]);
  const apiKey =
    typeof input.apiKey === 'string' && input.apiKey.trim().length > 0
      ? input.apiKey.trim()
      : savedKey;
  const baseUrl = input.baseUrl !== undefined ? input.baseUrl : (existing?.baseUrl ?? null);
  const fetchImpl = deps.fetchImpl ?? fetch;

  try {
    const { results } = await runProviderSearch({
      provider: input.provider,
      query: input.query,
      maxResults: 1,
      apiKey,
      baseUrl,
      fetchImpl,
    });
    const sampleTitle = results[0]?.title;
    return {
      ok: true,
      provider: input.provider,
      latencyMs: Math.max(0, Date.now() - started),
      resultCount: results.length,
      ...(sampleTitle !== undefined ? { sampleTitle } : {}),
    };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      provider: input.provider,
      latencyMs: Math.max(0, Date.now() - started),
      resultCount: 0,
      error: sanitizeProviderError(raw, apiKey),
    };
  }
}
