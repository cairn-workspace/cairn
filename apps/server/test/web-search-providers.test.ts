import { describe, expect, it } from 'vitest';
import {
  normalizeProviderBaseUrl,
  refusesKey,
  runProviderSearch,
  sanitizeProviderError,
} from '../src/integrations/web-search-providers.js';
import { HttpError } from '../src/lib/errors.js';

describe('web-search-providers', () => {
  it('validates provider base URLs, restricts http to searxng, and strips trailing slashes', () => {
    expect(normalizeProviderBaseUrl('brave', null)).toBeNull();
    expect(normalizeProviderBaseUrl('brave', '   ')).toBeNull();
    expect(normalizeProviderBaseUrl('brave', 'https://api.example.com/search///')).toBe(
      'https://api.example.com/search',
    );
    expect(normalizeProviderBaseUrl('searxng', 'http://localhost:8888/')).toBe(
      'http://localhost:8888',
    );
    expect(() => normalizeProviderBaseUrl('brave', 'http://api.example.com')).toThrow(HttpError);
    expect(() => normalizeProviderBaseUrl('searxng', 'ftp://localhost:8888')).toThrow(HttpError);
    expect(() => normalizeProviderBaseUrl('brave', 'not a url')).toThrow(HttpError);
  });

  it('sanitizes provider errors by redacting apiKey, collapsing whitespace, and capping at 240 chars', () => {
    const key = 'test-token';
    const cleaned = sanitizeProviderError(`  denied  for   ${key}  \n  details `, key);
    expect(cleaned).not.toContain(key);
    expect(cleaned).toContain('[REDACTED]');
    expect(cleaned).not.toContain('\n');

    expect(sanitizeProviderError('x'.repeat(300), null)).toHaveLength(240);
  });

  it('detects key-refusal HTTP status codes in refusesKey', () => {
    expect(refusesKey('brave returned HTTP 401: invalid')).toBe(true);
    expect(refusesKey('brave returned HTTP 403: forbidden')).toBe(true);
    expect(refusesKey('brave returned HTTP 422: bad')).toBe(true);
    expect(refusesKey('brave returned HTTP 500: boom')).toBe(false);
    expect(refusesKey('brave returned HTTP 429: rate')).toBe(false);
  });

  it('executes provider searches, parses and truncates results, and redacts HTTP errors', async () => {
    const seen: Array<{ url: string; method?: string }> = [];
    const braveFetch: typeof fetch = async (input, init) => {
      seen.push({ url: String(input), method: init?.method });
      return new Response(
        JSON.stringify({
          web: {
            results: [
              { url: 'https://a.test', title: 'A', description: 'desc A' },
              { url: 'https://b.test', title: '', snippet: 's'.repeat(1500) },
              { url: 'https://c.test', title: 'C', description: 'desc C' },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const res = await runProviderSearch({
      provider: 'brave',
      query: 'cairn test',
      maxResults: 2,
      apiKey: 'test-token',
      baseUrl: 'https://search.example.com/v1/',
      fetchImpl: braveFetch,
    });
    expect(seen[0]).toEqual({
      url: 'https://search.example.com/v1?q=cairn+test&count=2',
      method: 'GET',
    });
    expect(res.truncated).toBe(true);
    expect(res.results).toHaveLength(2);
    expect(res.results[1]?.title).toBe('https://b.test');
    expect(res.results[1]?.text).toHaveLength(1200);

    await expect(
      runProviderSearch({
        provider: 'tavily',
        query: 'q',
        maxResults: 5,
        apiKey: '',
        baseUrl: null,
        fetchImpl: braveFetch,
      }),
    ).rejects.toThrow(HttpError);

    const errKey = 'exa-secret-key-5555';
    await expect(
      runProviderSearch({
        provider: 'exa',
        query: 'q',
        maxResults: 5,
        apiKey: errKey,
        baseUrl: null,
        fetchImpl: async () => new Response(`bad key ${errKey}`, { status: 401 }),
      }),
    ).rejects.toThrow('exa returned HTTP 401: bad key [REDACTED]');
  });
});
