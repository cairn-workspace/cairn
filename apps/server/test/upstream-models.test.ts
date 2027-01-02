import { describe, expect, it } from 'vitest';
import {
  failureForStatus,
  fetchUpstreamModels,
  redactedUpstreamDetail,
  upstreamMessage,
} from '../src/accounts/providers/upstream-models.js';

describe('upstream-models', () => {
  it('extracts JSON error fields or strips HTML tags in upstreamMessage', () => {
    expect(upstreamMessage(JSON.stringify({ error: { message: 'bad key' } }))).toBe('bad key');
    expect(upstreamMessage(JSON.stringify({ error: 'rate limited' }))).toBe('rate limited');
    expect(upstreamMessage(JSON.stringify({ detail: 'not found' }))).toBe('not found');
    expect(upstreamMessage('<html><body><h1>502 Bad Gateway</h1></body></html>').trim()).toBe(
      '502 Bad Gateway',
    );
  });

  it('redacts secrets and URL credentials and clips long details in redactedUpstreamDetail', () => {
    expect(redactedUpstreamDetail('   ', [])).toBeNull();
    const detail = redactedUpstreamDetail(
      'Failed calling https://user:secret@api.example.com with sk-custom-secret-token-9999',
      ['sk-custom-secret-token-9999'],
    );
    expect(detail).not.toBeNull();
    expect(detail).not.toContain('user:secret@');
    expect(detail).not.toContain('sk-custom-secret-token-9999');
    expect(detail).toContain('https://api.example.com');

    const longDetail = redactedUpstreamDetail('a'.repeat(200), []);
    expect(longDetail).toHaveLength(160);
    expect(longDetail?.endsWith('…')).toBe(true);
  });

  it('maps HTTP status codes to ProviderFailure in failureForStatus', () => {
    expect(failureForStatus(401)).toBe('auth');
    expect(failureForStatus(403)).toBe('auth');
    expect(failureForStatus(404)).toBe('not-found');
    expect(failureForStatus(429)).toBe('rate-limit');
    expect(failureForStatus(500)).toBe('upstream');
  });

  it('builds URLs/headers, deduplicates and sorts models, and maps fetch failures', async () => {
    const seen: Array<{ url: string; headers: unknown }> = [];
    const okFetch: typeof globalThis.fetch = async (input, init) => {
      seen.push({ url: String(input), headers: init?.headers });
      return new Response(
        JSON.stringify({
          data: [
            { id: 'b-model', display_name: 'Model B' },
            { id: 'a-model', name: 'Model A' },
            { id: 'a-model', name: 'Duplicate A' },
            { id: 'c-model' },
            { id: '   ' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const anthropicRes = await fetchUpstreamModels({
      fetch: okFetch,
      timeoutMs: 1000,
      baseUrl: 'https://api.anthropic.com/',
      api: 'anthropic-messages',
      authHeader: false,
      apiKey: 'ant-key',
    });
    expect(anthropicRes).toEqual({
      ok: true,
      models: [
        { id: 'a-model', name: 'Model A' },
        { id: 'b-model', name: 'Model B' },
        { id: 'c-model', name: 'c-model' },
      ],
    });
    expect(seen[0]?.url).toBe('https://api.anthropic.com/v1/models?limit=1000');
    expect(seen[0]?.headers).toMatchObject({
      'anthropic-version': '2023-06-01',
      'x-api-key': 'ant-key',
    });

    await fetchUpstreamModels({
      fetch: okFetch,
      timeoutMs: 1000,
      baseUrl: 'https://api.openai.com/v1/',
      api: 'openai-completions',
      authHeader: true,
      apiKey: 'oa-key',
    });
    expect(seen[1]?.url).toBe('https://api.openai.com/v1/models');
    expect(seen[1]?.headers).toMatchObject({ Authorization: 'Bearer oa-key' });

    const errStatus = await fetchUpstreamModels({
      fetch: async () => new Response('denied', { status: 403 }),
      timeoutMs: 1000,
      baseUrl: 'https://api.openai.com',
      api: 'openai-completions',
      authHeader: true,
      apiKey: null,
    });
    expect(errStatus).toEqual({ ok: false, failure: 'auth', httpStatus: 403 });

    const netErr = await fetchUpstreamModels({
      fetch: async () => {
        throw new Error('ECONNREFUSED');
      },
      timeoutMs: 1000,
      baseUrl: 'https://api.openai.com',
      api: 'openai-completions',
      authHeader: true,
      apiKey: null,
    });
    expect(netErr).toEqual({ ok: false, failure: 'network', httpStatus: null });

    const badPayload = await fetchUpstreamModels({
      fetch: async () => new Response(JSON.stringify({ nope: true }), { status: 200 }),
      timeoutMs: 1000,
      baseUrl: 'https://api.openai.com',
      api: 'openai-completions',
      authHeader: true,
      apiKey: null,
    });
    expect(badPayload).toEqual({ ok: false, failure: 'invalid', httpStatus: null });
  });
});
