import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type FakeServiceSuite, type OAuthVendorId, startFakeServiceSuite } from './index.js';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

describe('s169 fake external services contract check', () => {
  let suite: FakeServiceSuite;

  beforeAll(async () => {
    suite = await startFakeServiceSuite();
  });

  afterAll(async () => {
    await suite.close();
  });

  beforeEach(() => {
    suite.model.reset();
    suite.im.reset();
  });

  it('OpenAI /v1/models and /v1/chat/completions (JSON, tool_calls, SSE, 429) match real wire shapes', async () => {
    const modelsRes = await fetch(`${suite.model.url}/v1/models`);
    expect(modelsRes.status).toBe(200);
    const modelsJson: unknown = await modelsRes.json();
    expect(isRecord(modelsJson) && modelsJson.object === 'list').toBe(true);

    suite.model.enqueue({
      text: 'Hello from fake OpenAI',
      usage: { inputTokens: 15, outputTokens: 7 },
    });
    const jsonRes = await fetch(`${suite.model.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(jsonRes.status).toBe(200);
    const jsonBody = (await jsonRes.json()) as {
      object: string;
      choices: Array<{ message: { role: string; content: string }; finish_reason: string }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(jsonBody.object).toBe('chat.completion');
    expect(jsonBody.choices[0]?.message.content).toBe('Hello from fake OpenAI');
    expect(jsonBody.usage.total_tokens).toBe(22);

    suite.model.enqueue({
      toolCalls: [{ id: 'call_weather_1', name: 'get_weather', arguments: { city: 'Tokyo' } }],
    });
    const toolRes = await fetch(`${suite.model.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4.1', messages: [{ role: 'user', content: 'weather' }] }),
    });
    const toolBody = (await toolRes.json()) as {
      choices: Array<{
        finish_reason: string;
        message: {
          tool_calls: Array<{ id: string; function: { name: string; arguments: string } }>;
        };
      }>;
    };
    expect(toolBody.choices[0]?.finish_reason).toBe('tool_calls');
    expect(toolBody.choices[0]?.message.tool_calls[0]?.function.name).toBe('get_weather');

    suite.model.enqueue({ chunks: ['Hel', 'lo SSE'] });
    const sseRes = await fetch(`${suite.model.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'gpt-4.1',
        stream: true,
        messages: [{ role: 'user', content: 'stream' }],
      }),
    });
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sseRes.text();
    expect(sseText).toContain('"chat.completion.chunk"');
    expect(sseText).toContain('data: [DONE]');

    suite.model.enqueue({ status: 429, retryAfterSeconds: 3 });
    const rlRes = await fetch(`${suite.model.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4.1', messages: [] }),
    });
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get('retry-after')).toBe('3');
    const rlBody = (await rlRes.json()) as { error: { type: string; code: string } };
    expect(rlBody.error.type).toBe('rate_limit_error');
    expect(rlBody.error.code).toBe('rate_limit_exceeded');
  });

  it('OpenAI /v1/responses supports JSON and SSE streaming', async () => {
    suite.model.enqueue({ text: 'Responses API reply' });
    const res = await fetch(`${suite.model.url}/v1/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4.1', input: 'hello' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { object: string; output_text: string; status: string };
    expect(body.object).toBe('response');
    expect(body.output_text).toBe('Responses API reply');
    expect(body.status).toBe('completed');
  });

  it('Anthropic /v1/messages (JSON, tool_use, SSE event sequence, 429) matches real wire shapes', async () => {
    suite.model.enqueue({
      text: 'Claude reply',
      toolCalls: [{ id: 'toolu_1', name: 'read_file', arguments: { path: 'README.md' } }],
    });
    const res = await fetch(`${suite.model.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-4-20250514',
        messages: [{ role: 'user', content: 'read' }],
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      type: string;
      stop_reason: string;
      content: Array<{ type: string; name?: string }>;
    };
    expect(body.type).toBe('message');
    expect(body.stop_reason).toBe('tool_use');
    expect(body.content.some((c) => c.type === 'tool_use' && c.name === 'read_file')).toBe(true);

    suite.model.enqueue({ chunks: ['Anthropic ', 'stream'] });
    const sseRes = await fetch(`${suite.model.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-20250514', stream: true, messages: [] }),
    });
    const sseText = await sseRes.text();
    expect(sseText).toContain('event: message_start');
    expect(sseText).toContain('event: content_block_delta');
    expect(sseText).toContain('event: message_stop');

    suite.model.enqueue({ status: 429 });
    const rlRes = await fetch(`${suite.model.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-4-20250514', messages: [] }),
    });
    expect(rlRes.status).toBe(429);
    const rlBody = (await rlRes.json()) as { type: string; error: { type: string } };
    expect(rlBody.type).toBe('error');
    expect(rlBody.error.type).toBe('rate_limit_error');
  });

  it('Gemini generateContent and streamGenerateContent (functionCall, usageMetadata, 429) match real wire shapes', async () => {
    suite.model.enqueue({
      text: 'Gemini reply',
      toolCalls: [{ name: 'search', arguments: { q: 'cairn' } }],
    });
    const res = await fetch(`${suite.model.url}/v1beta/models/gemini-2.5-pro:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi' }] }] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      candidates: Array<{
        content: { parts: Array<{ text?: string; functionCall?: { name: string } }> };
      }>;
      usageMetadata: { totalTokenCount: number };
    };
    expect(body.candidates[0]?.content.parts.some((p) => p.functionCall?.name === 'search')).toBe(
      true,
    );
    expect(body.usageMetadata.totalTokenCount).toBeGreaterThan(0);

    suite.model.enqueue({ status: 429 });
    const rlRes = await fetch(
      `${suite.model.url}/v1beta/models/gemini-2.5-pro:streamGenerateContent`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ contents: [] }),
      },
    );
    expect(rlRes.status).toBe(429);
    const rlBody = (await rlRes.json()) as { error: { status: string } };
    expect(rlBody.error.status).toBe('RESOURCE_EXHAUSTED');
  });

  it('OAuth Device Flow and Browser PKCE Flow work across all vendors without real logins', async () => {
    const vendors: OAuthVendorId[] = ['chatgpt', 'claude', 'copilot', 'xai', 'antigravity'];
    for (const vendor of vendors) {
      const urls = suite.oauth.vendorUrls(vendor);

      // 1. Device flow: pending -> approve -> token
      const devRes = await fetch(urls.deviceAuthorizationUrl, { method: 'POST' });
      expect(devRes.status).toBe(200);
      const dev = (await devRes.json()) as { device_code: string; user_code: string };

      const pendingRes = await fetch(urls.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: dev.device_code,
        }),
      });
      expect(pendingRes.status).toBe(400);
      expect(((await pendingRes.json()) as { error: string }).error).toBe('authorization_pending');

      expect(suite.oauth.approveDeviceCode(dev.user_code)).toBe(true);

      const tokRes = await fetch(urls.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          device_code: dev.device_code,
        }),
      });
      expect(tokRes.status).toBe(200);
      const tok = (await tokRes.json()) as { access_token: string; token_type: string };
      expect(tok.token_type).toBe('Bearer');
      expect(tok.access_token).toContain(`fake_${vendor}_at_`);

      // 2. Browser PKCE flow: authorize -> invalid verifier rejected -> valid verifier succeeds
      const verifier = `verifier-${vendor}-secret-1234567890`;
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      const authUrl = new URL(urls.authorizeUrl);
      authUrl.searchParams.set('redirect_uri', 'http://127.0.0.1:9999/cb');
      authUrl.searchParams.set('state', 'st-1');
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');

      const authRes = await fetch(authUrl, { redirect: 'manual' });
      expect(authRes.status).toBe(302);
      const loc = new URL(authRes.headers.get('location') ?? '');
      const code = loc.searchParams.get('code') ?? '';
      expect(loc.searchParams.get('state')).toBe('st-1');

      const badRes = await fetch(urls.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'http://127.0.0.1:9999/cb',
          code_verifier: 'wrong-verifier',
        }),
      });
      expect(badRes.status).toBe(400);

      const okRes = await fetch(urls.tokenUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code',
          code,
          redirect_uri: 'http://127.0.0.1:9999/cb',
          code_verifier: verifier,
        }),
      });
      expect(okRes.status).toBe(200);
      const pkceTok = (await okRes.json()) as { access_token: string };
      const uiRes = await fetch(urls.userInfoUrl, {
        headers: { authorization: `Bearer ${pkceTok.access_token}` },
      });
      expect(uiRes.status).toBe(200);
      expect(((await uiRes.json()) as { vendor: string }).vendor).toBe(vendor);
    }
  });

  it('Fake IM server enforces auth token and records outbound/inbound messages', async () => {
    const unauth = await fetch(`${suite.im.url}/im/messages`);
    expect(unauth.status).toBe(401);

    const sendRes = await fetch(`${suite.im.url}/im/send`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${suite.im.authToken}`,
      },
      body: JSON.stringify({ channel: 'wechat', to: 'user-1', text: 'Build green!' }),
    });
    expect(sendRes.status).toBe(200);
    expect(suite.im.messages).toHaveLength(1);
    expect(suite.im.messages[0]?.direction).toBe('outbound');
  });
});
