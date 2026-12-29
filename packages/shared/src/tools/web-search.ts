import { z } from 'zod';

export const WEB_SEARCH_PROVIDERS = [
  'tavily',
  'brave',
  'exa',
  'perplexity',
  'serper',
  'firecrawl',
  'bocha',
  'jina',
  'searxng',
] as const;

export const webProviderSchema = z.enum(WEB_SEARCH_PROVIDERS);
export type WebProvider = z.infer<typeof webProviderSchema>;

export const WEB_TAVILY_KEY_SECRET = 'TAVILY_API_KEY';
export const WEB_BRAVE_KEY_SECRET = 'BRAVE_SEARCH_API_KEY';
export const WEB_EXA_KEY_SECRET = 'EXA_API_KEY';
export const WEB_PERPLEXITY_KEY_SECRET = 'PERPLEXITY_API_KEY';
export const WEB_SERPER_KEY_SECRET = 'SERPER_API_KEY';
export const WEB_FIRECRAWL_KEY_SECRET = 'FIRECRAWL_API_KEY';
export const WEB_BOCHA_KEY_SECRET = 'BOCHA_API_KEY';
export const WEB_JINA_KEY_SECRET = 'JINA_API_KEY';
export const WEB_SEARXNG_KEY_SECRET = 'SEARXNG_API_KEY';
export const WEB_SEARCH_CONFIG_SECRET = 'web_search.config';

export const WEB_SEARCH_SECRET_NAMES: Record<WebProvider, string> = {
  tavily: WEB_TAVILY_KEY_SECRET,
  brave: WEB_BRAVE_KEY_SECRET,
  exa: WEB_EXA_KEY_SECRET,
  perplexity: WEB_PERPLEXITY_KEY_SECRET,
  serper: WEB_SERPER_KEY_SECRET,
  firecrawl: WEB_FIRECRAWL_KEY_SECRET,
  bocha: WEB_BOCHA_KEY_SECRET,
  jina: WEB_JINA_KEY_SECRET,
  searxng: WEB_SEARXNG_KEY_SECRET,
};

export const WEB_SEARCH_DEFAULT_ORDER: readonly WebProvider[] = [...WEB_SEARCH_PROVIDERS];

const WEB_SEARCH_SECRET_NAME_SET: ReadonlySet<string> = new Set(
  Object.values(WEB_SEARCH_SECRET_NAMES),
);

export function isWebSearchSecretName(name: string): boolean {
  return WEB_SEARCH_SECRET_NAME_SET.has(name);
}

export interface WebSearchProviderMeta {
  readonly provider: WebProvider;
  readonly label: string;
  readonly secretName: string;
  readonly requiresApiKey: boolean;
  readonly requiresBaseUrl: boolean;
  readonly defaultBaseUrl: string | null;
  readonly keyPage: string | null;
}

export const WEB_SEARCH_PROVIDER_META: Record<WebProvider, WebSearchProviderMeta> = {
  tavily: {
    provider: 'tavily',
    label: 'Tavily',
    secretName: WEB_TAVILY_KEY_SECRET,
    requiresApiKey: true,
    requiresBaseUrl: false,
    defaultBaseUrl: 'https://api.tavily.com/search',
    keyPage: 'https://app.tavily.com',
  },
  brave: {
    provider: 'brave',
    label: 'Brave Search',
    secretName: WEB_BRAVE_KEY_SECRET,
    requiresApiKey: true,
    requiresBaseUrl: false,
    defaultBaseUrl: 'https://api.search.brave.com/res/v1/web/search',
    keyPage: 'https://api-dashboard.search.brave.com/app/keys',
  },
  exa: {
    provider: 'exa',
    label: 'Exa',
    secretName: WEB_EXA_KEY_SECRET,
    requiresApiKey: true,
    requiresBaseUrl: false,
    defaultBaseUrl: 'https://api.exa.ai/search',
    keyPage: 'https://dashboard.exa.ai/api-keys',
  },
  perplexity: {
    provider: 'perplexity',
    label: 'Perplexity',
    secretName: WEB_PERPLEXITY_KEY_SECRET,
    requiresApiKey: true,
    requiresBaseUrl: false,
    defaultBaseUrl: 'https://api.perplexity.ai/search',
    keyPage: 'https://www.perplexity.ai/settings/api',
  },
  serper: {
    provider: 'serper',
    label: 'Serper',
    secretName: WEB_SERPER_KEY_SECRET,
    requiresApiKey: true,
    requiresBaseUrl: false,
    defaultBaseUrl: 'https://google.serper.dev/search',
    keyPage: 'https://serper.dev/api-keys',
  },
  firecrawl: {
    provider: 'firecrawl',
    label: 'Firecrawl',
    secretName: WEB_FIRECRAWL_KEY_SECRET,
    requiresApiKey: true,
    requiresBaseUrl: false,
    defaultBaseUrl: 'https://api.firecrawl.dev/v1/search',
    keyPage: 'https://www.firecrawl.dev/app/api-keys',
  },
  bocha: {
    provider: 'bocha',
    label: 'Bocha',
    secretName: WEB_BOCHA_KEY_SECRET,
    requiresApiKey: true,
    requiresBaseUrl: false,
    defaultBaseUrl: 'https://api.bochaai.com/v1/web-search',
    keyPage: 'https://open.bochaai.com/api-keys',
  },
  jina: {
    provider: 'jina',
    label: 'Jina Search',
    secretName: WEB_JINA_KEY_SECRET,
    requiresApiKey: true,
    requiresBaseUrl: false,
    defaultBaseUrl: 'https://s.jina.ai/',
    keyPage: 'https://jina.ai/api-dashboard/key-manager',
  },
  searxng: {
    provider: 'searxng',
    label: 'SearXNG',
    secretName: WEB_SEARXNG_KEY_SECRET,
    requiresApiKey: false,
    requiresBaseUrl: true,
    defaultBaseUrl: null,
    keyPage: null,
  },
};

export const webSearchEnginePatchSchema = z.object({
  enabled: z.boolean().optional(),
  apiKey: z.string().max(4096).optional(),
  clearApiKey: z.boolean().optional(),
  baseUrl: z.string().max(2048).nullable().optional(),
});
export type WebSearchEnginePatch = z.infer<typeof webSearchEnginePatchSchema>;

export const webSearchUpdateBodySchema = z.object({
  primaryProvider: webProviderSchema.nullable().optional(),
  fallbackOrder: z.array(webProviderSchema).max(WEB_SEARCH_PROVIDERS.length).optional(),
  engines: z.partialRecord(webProviderSchema, webSearchEnginePatchSchema).optional(),
});
export type WebSearchUpdateBody = z.infer<typeof webSearchUpdateBodySchema>;

export const webSearchProviderStatusSchema = z.object({
  provider: webProviderSchema,
  label: z.string(),
  secretName: z.string(),
  configured: z.boolean(),
  hasApiKey: z.boolean(),
  enabled: z.boolean(),
  requiresApiKey: z.boolean(),
  requiresBaseUrl: z.boolean(),
  baseUrl: z.string().nullable(),
});
export type WebSearchProviderStatus = z.infer<typeof webSearchProviderStatusSchema>;

export const webSearchConfigResponseSchema = z.object({
  primaryProvider: webProviderSchema.nullable(),
  fallbackOrder: z.array(webProviderSchema),
  providers: z.array(webSearchProviderStatusSchema),
});
export type WebSearchConfigResponse = z.infer<typeof webSearchConfigResponseSchema>;

export const webSearchRequestSchema = z.object({
  query: z.string().trim().min(1).max(1000),
  maxResults: z.number().int().min(1).max(20).optional().default(5),
  provider: webProviderSchema.optional(),
});
export type WebSearchRequest = z.infer<typeof webSearchRequestSchema>;

export const webSearchTestBodySchema = z.object({
  provider: webProviderSchema,
  apiKey: z.string().max(4096).optional(),
  baseUrl: z.string().max(2048).nullable().optional(),
  query: z.string().trim().min(1).max(200).optional().default('Cairn'),
});
export type WebSearchTestBody = z.infer<typeof webSearchTestBodySchema>;

export const webSearchTestResponseSchema = z.object({
  ok: z.boolean(),
  provider: webProviderSchema,
  latencyMs: z.number().int().nonnegative(),
  resultCount: z.number().int().nonnegative(),
  sampleTitle: z.string().optional(),
  error: z.string().optional(),
});
export type WebSearchTestResponse = z.infer<typeof webSearchTestResponseSchema>;

export const webResultSchema = z.object({
  url: z.string(),
  title: z.string(),
  text: z.string(),
  fetchedAt: z.string(),
});
export type WebResult = z.infer<typeof webResultSchema>;

export const webToolOutputSchema = z.object({
  provider: webProviderSchema,
  results: z.array(webResultSchema),
  truncated: z.boolean(),
  fallbackUsed: z.boolean().optional(),
  attemptedProviders: z.array(webProviderSchema).optional(),
});
export type WebToolOutput = z.infer<typeof webToolOutputSchema>;
