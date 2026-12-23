import { describe, expect, test } from 'vitest';
import {
  isDaemonReadSecretName,
  isWebSearchSecretName,
  MACHINE_API_ROUTES,
  WEB_BRAVE_KEY_SECRET,
  WEB_EXA_KEY_SECRET,
  WEB_SEARCH_DEFAULT_ORDER,
  WEB_SEARCH_PROVIDERS,
  WEB_SEARCH_SECRET_NAMES,
  webProviderSchema,
  webSearchRequestSchema,
  webSearchTestBodySchema,
  webSearchUpdateBodySchema,
  webToolOutputSchema,
} from '../src/index.js';

describe('web-search shared contracts', () => {
  test('supports all 9 built-in search providers and preserves legacy secret names', () => {
    expect(WEB_SEARCH_PROVIDERS).toEqual([
      'tavily',
      'brave',
      'exa',
      'perplexity',
      'serper',
      'firecrawl',
      'bocha',
      'jina',
      'searxng',
    ]);
    expect(WEB_EXA_KEY_SECRET).toBe('EXA_API_KEY');
    expect(WEB_BRAVE_KEY_SECRET).toBe('BRAVE_SEARCH_API_KEY');
    expect(WEB_SEARCH_DEFAULT_ORDER).toHaveLength(WEB_SEARCH_PROVIDERS.length);

    for (const provider of WEB_SEARCH_PROVIDERS) {
      expect(webProviderSchema.parse(provider)).toBe(provider);
      const secretName = WEB_SEARCH_SECRET_NAMES[provider];
      expect(isWebSearchSecretName(secretName)).toBe(true);
      expect(isDaemonReadSecretName(secretName)).toBe(true);
    }
    expect(isWebSearchSecretName('UNRELATED_SECRET')).toBe(false);
  });

  test('validates search request, config update, test connection, and output schemas', () => {
    expect(webSearchRequestSchema.parse({ query: 'cairn orchestration' })).toEqual({
      query: 'cairn orchestration',
      maxResults: 5,
    });
    expect(
      webSearchUpdateBodySchema.parse({
        primaryProvider: 'tavily',
        fallbackOrder: ['tavily', 'brave', 'searxng'],
        engines: {
          tavily: { enabled: true, apiKey: 'tvly-test-key' },
          searxng: { enabled: true, baseUrl: 'https://search.example.com' },
        },
      }).primaryProvider,
    ).toBe('tavily');
    expect(webSearchTestBodySchema.parse({ provider: 'brave' }).query).toBe('Cairn');
    expect(
      webToolOutputSchema.parse({
        provider: 'tavily',
        results: [
          {
            url: 'https://example.com',
            title: 'Example',
            text: 'Snippet',
            fetchedAt: '2026-12-23T00:00:00.000Z',
          },
        ],
        truncated: false,
        fallbackUsed: true,
        attemptedProviders: ['exa', 'tavily'],
      }).fallbackUsed,
    ).toBe(true);
    expect(MACHINE_API_ROUTES.oarWebSearch).toBe('/api/machine/oar/web-search');
  });
});
