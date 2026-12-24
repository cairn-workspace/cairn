import {
  WEB_SEARCH_PROVIDERS,
  WEB_SEARCH_SECRET_NAMES,
  type WebProvider,
  type WebSearchConfigResponse,
  type WebSearchTestResponse,
  type WebToolOutput,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { secret } from '../src/db/schema.js';
import {
  executeWebSearch,
  readWebSearchConfig,
  saveWebSearchConfig,
  testWebSearchConnection,
} from '../src/services/integrations/web-search.js';
import { bootServer, req, type TestServer } from './helpers.js';

let s: TestServer;

function makeFetch(
  fn: (input: string | URL | Request, init?: RequestInit) => Promise<Response>,
): typeof fetch {
  return Object.assign(fn, { preconnect: () => {} });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function mockProviderPayload(provider: WebProvider): unknown {
  switch (provider) {
    case 'tavily':
      return {
        results: [{ url: 'https://tavily.example/1', title: 'Tavily Hit', content: 'Tavily body' }],
      };
    case 'brave':
      return {
        web: {
          results: [
            { url: 'https://brave.example/1', title: 'Brave Hit', description: 'Brave body' },
          ],
        },
      };
    case 'exa':
      return {
        results: [{ url: 'https://exa.example/1', title: 'Exa Hit', text: 'Exa body' }],
      };
    case 'perplexity':
      return {
        results: [
          { url: 'https://pplx.example/1', title: 'Perplexity Hit', snippet: 'Perplexity body' },
        ],
      };
    case 'serper':
      return {
        organic: [
          { link: 'https://serper.example/1', title: 'Serper Hit', snippet: 'Serper body' },
        ],
      };
    case 'firecrawl':
      return {
        data: [
          {
            url: 'https://firecrawl.example/1',
            title: 'Firecrawl Hit',
            description: 'Firecrawl body',
          },
        ],
      };
    case 'bocha':
      return {
        data: {
          webPages: {
            value: [{ url: 'https://bocha.example/1', name: 'Bocha Hit', snippet: 'Bocha body' }],
          },
        },
      };
    case 'jina':
      return {
        data: [{ url: 'https://jina.example/1', title: 'Jina Hit', content: 'Jina body' }],
      };
    case 'searxng':
      return {
        results: [
          { url: 'https://searx.example/1', title: 'SearXNG Hit', content: 'SearXNG body' },
        ],
      };
  }
}

beforeEach(() => {
  s = bootServer();
});

describe('built-in multi-engine web search backend (#6440)', () => {
  test('stores API keys encrypted via SecretBox and never exposes plaintext in config responses', async () => {
    const putRes = await req(s.app, 'PUT', `/api/teams/${s.team.id}/web-search`, {
      primaryProvider: 'tavily',
      fallbackOrder: ['tavily', 'brave', 'searxng'],
      engines: {
        tavily: { enabled: true, apiKey: 'tvly-super-secret-value-123' },
        searxng: { enabled: true, baseUrl: 'https://search.internal.example' },
      },
    });
    expect(putRes.status).toBe(200);
    const body = (await putRes.json()) as WebSearchConfigResponse;
    expect(body.primaryProvider).toBe('tavily');
    expect(body.fallbackOrder.slice(0, 3)).toEqual(['tavily', 'brave', 'searxng']);
    expect(JSON.stringify(body)).not.toContain('tvly-super-secret-value-123');

    const tavily = body.providers.find((p) => p.provider === 'tavily');
    const searxng = body.providers.find((p) => p.provider === 'searxng');
    expect(tavily).toMatchObject({ configured: true, hasApiKey: true, enabled: true });
    expect(searxng).toMatchObject({
      configured: true,
      hasApiKey: false,
      enabled: true,
      baseUrl: 'https://search.internal.example',
    });

    const row = s.db
      .select()
      .from(secret)
      .where(eq(secret.name, WEB_SEARCH_SECRET_NAMES.tavily))
      .get();
    expect(row?.valueCipher).toBeTruthy();
    expect(row?.valueCipher).not.toContain('tvly-super-secret-value-123');
    expect(s.secretBox.open(row?.valueCipher ?? '')).toBe('tvly-super-secret-value-123');

    const cleared = await req(s.app, 'PUT', `/api/teams/${s.team.id}/web-search`, {
      engines: { tavily: { clearApiKey: true } },
    });
    expect(cleared.status).toBe(200);
    const afterClear = (await cleared.json()) as WebSearchConfigResponse;
    expect(afterClear.providers.find((p) => p.provider === 'tavily')?.configured).toBe(false);
  });

  test('executes all 9 search engine adapters and normalizes results', async () => {
    for (const provider of WEB_SEARCH_PROVIDERS) {
      const fetchMock = vi.fn(async () => jsonResponse(mockProviderPayload(provider)));
      saveWebSearchConfig({ db: s.db, box: s.secretBox }, s.team.id, {
        primaryProvider: provider,
        engines: {
          [provider]:
            provider === 'searxng'
              ? { enabled: true, baseUrl: 'https://searx.example.org' }
              : { enabled: true, apiKey: `key-for-${provider}` },
        },
      });
      const output = await executeWebSearch(
        { db: s.db, box: s.secretBox, fetchImpl: makeFetch(fetchMock) },
        s.team.id,
        { query: 'cairn multi-engine', maxResults: 3, provider },
      );
      expect(output.provider).toBe(provider);
      expect(output.results).toHaveLength(1);
      expect(output.results[0]?.url).toContain('https://');
      expect(output.results[0]?.title.length).toBeGreaterThan(0);
      expect(output.results[0]?.text.length).toBeGreaterThan(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  test('automatically falls back to the next configured engine when primary fails', async () => {
    saveWebSearchConfig({ db: s.db, box: s.secretBox }, s.team.id, {
      primaryProvider: 'tavily',
      fallbackOrder: ['tavily', 'brave', 'exa'],
      engines: {
        tavily: { enabled: true, apiKey: 'tvly-primary-key' },
        brave: { enabled: true, apiKey: 'brave-backup-key' },
      },
    });
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      if (new URL(String(input)).hostname === 'api.tavily.com')
        return jsonResponse({ error: 'rate limited' }, 429);
      return jsonResponse(mockProviderPayload('brave'));
    });
    const output = await executeWebSearch(
      { db: s.db, box: s.secretBox, fetchImpl: makeFetch(fetchMock) },
      s.team.id,
      { query: 'fallback test', maxResults: 5 },
    );
    expect(output.provider).toBe('brave');
    expect(output.fallbackUsed).toBe(true);
    expect(output.attemptedProviders).toEqual(['tavily', 'brave']);
    expect(output.results[0]?.title).toBe('Brave Hit');
  });

  test('supports test-connection API with draft or saved keys and redacts secrets on error', async () => {
    const okFetch = vi.fn(async () => jsonResponse(mockProviderPayload('exa')));
    const ok = await testWebSearchConnection(
      { db: s.db, box: s.secretBox, fetchImpl: makeFetch(okFetch) },
      s.team.id,
      { provider: 'exa', apiKey: 'exa-draft-key-999', query: 'Cairn' },
    );
    expect(ok).toMatchObject({ ok: true, provider: 'exa', resultCount: 1, sampleTitle: 'Exa Hit' });

    const failFetch = vi.fn(
      async () => new Response('unauthorized for key exa-secret-leak-888', { status: 401 }),
    );
    const failed = await testWebSearchConnection(
      { db: s.db, box: s.secretBox, fetchImpl: makeFetch(failFetch) },
      s.team.id,
      { provider: 'exa', apiKey: 'exa-secret-leak-888', query: 'Cairn' },
    );
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain('401');
    expect(failed.error).not.toContain('exa-secret-leak-888');

    const routeRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/web-search/test`, {
      provider: 'searxng',
      baseUrl: '',
    });
    expect(routeRes.status).toBe(200);
    const routeBody = (await routeRes.json()) as WebSearchTestResponse;
    expect(routeBody.ok).toBe(false);
    expect(readWebSearchConfig({ db: s.db, box: s.secretBox }, s.team.id).providers).toHaveLength(
      9,
    );
  });

  test('query route returns normalized WebToolOutput via configured engines', async () => {
    const customFetch = vi.fn(async () => jsonResponse(mockProviderPayload('serper')));
    const s2 = bootServer({ webSearchFetch: makeFetch(customFetch) });
    await req(s2.app, 'PUT', `/api/teams/${s2.team.id}/web-search`, {
      primaryProvider: 'serper',
      engines: { serper: { enabled: true, apiKey: 'serper-live-key' } },
    });
    const res = await req(s2.app, 'POST', `/api/teams/${s2.team.id}/web-search/query`, {
      query: 'cairn search',
      maxResults: 3,
    });
    expect(res.status).toBe(200);
    const out = (await res.json()) as WebToolOutput;
    expect(out.provider).toBe('serper');
    expect(out.results[0]?.title).toBe('Serper Hit');
  });
});
