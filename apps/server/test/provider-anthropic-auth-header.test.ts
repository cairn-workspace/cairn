import { sql } from 'drizzle-orm';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { bootServer, req } from './helpers.js';

const MINIMAX_KEY = 'sk-cp-minimax-secret-12345678909999';

type CapturedCall = { url: string; headers: Headers };

function stubAnthropicFetch(status: number, body: object | string): CapturedCall[] {
  const calls: CapturedCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn<typeof globalThis.fetch>(async (url, init) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers) });
      return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: {
          'content-type':
            typeof body === 'string' && body.startsWith('event:')
              ? 'text/event-stream'
              : 'application/json',
        },
      });
    }),
  );
  return calls;
}

const ANTHROPIC_OK_SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","content":[],"model":"MiniMax-M2.7","stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}',
  '',
  'event: content_block_start',
  'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"pong"}}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":1}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
].join('\n');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Anthropic preset authHeader and MiniMax diagnostics', () => {
  test('defaults authHeader to false for minimax-cn when omitted, exposes masked key, and sends x-api-key', async () => {
    const s = bootServer();
    const createRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: 'minimax-cn',
      label: 'MiniMax (China)',
      api: 'anthropic-messages',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      apiKey: MINIMAX_KEY,
      models: [{ id: 'MiniMax-M2.7', name: 'MiniMax-M2.7' }],
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      id: string;
      authHeader: boolean;
      apiKeyMask: string | null;
    };
    expect(created.authHeader).toBe(false);
    expect(created.apiKeyMask).toBe('sk-c••••9999');

    const calls = stubAnthropicFetch(200, ANTHROPIC_OK_SSE);
    const testRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/providers/${created.id}/test`,
      { modelId: 'MiniMax-M2.7' },
    );
    expect(testRes.status).toBe(200);
    const probe = (await testRes.json()) as { status: string };
    expect(probe.status).toBe('ok');
    expect(calls.length).toBe(1);
    expect(calls[0]?.headers.get('x-api-key')).toBe(MINIMAX_KEY);
    expect(calls[0]?.headers.get('authorization')).toBeNull();
  });

  test('repairs legacy preset minimax-cn row persisted with authHeader=1', async () => {
    const s = bootServer();
    const createRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: 'minimax-cn',
      label: 'MiniMax (China)',
      api: 'anthropic-messages',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      authHeader: true,
      apiKey: MINIMAX_KEY,
      models: [{ id: 'MiniMax-M2.7', name: 'MiniMax-M2.7' }],
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    s.db.run(sql`UPDATE provider SET authHeader = 1 WHERE id = ${created.id}`);

    const listRes = await req(s.app, 'GET', `/api/teams/${s.team.id}/providers`);
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as {
      providers: Array<{ id: string; authHeader: boolean; apiKeyMask: string | null }>;
    };
    const row = listed.providers.find((p) => p.id === created.id);
    expect(row?.authHeader).toBe(false);
    expect(row?.apiKeyMask).toBe('sk-c••••9999');

    const calls = stubAnthropicFetch(200, ANTHROPIC_OK_SSE);
    const testRes = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/providers/${created.id}/test`,
      { modelId: 'MiniMax-M2.7' },
    );
    expect(testRes.status).toBe(200);
    expect(calls[0]?.headers.get('x-api-key')).toBe(MINIMAX_KEY);
    expect(calls[0]?.headers.get('authorization')).toBeNull();

    const dbRows = s.db.all<{ authHeader: number }>(
      sql`SELECT authHeader FROM provider WHERE id = ${created.id}`,
    );
    expect(dbRows[0]?.authHeader).toBe(0);
  });

  test('returns actionable error guidance for MiniMax 401 invalid api key and 402 insufficient balance (1008)', async () => {
    const s = bootServer();
    const createRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers`, {
      providerId: 'minimax-cn',
      label: 'MiniMax (China)',
      api: 'anthropic-messages',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      apiKey: MINIMAX_KEY,
      models: [{ id: 'MiniMax-M2.7', name: 'MiniMax-M2.7' }],
    });
    const created = (await createRes.json()) as { id: string };

    stubAnthropicFetch(401, {
      error: { type: 'authentication_error', message: 'invalid api key' },
    });
    const res401 = await req(
      s.app,
      'POST',
      `/api/teams/${s.team.id}/providers/${created.id}/test`,
      { modelId: 'MiniMax-M2.7' },
    );
    const data401 = (await res401.json()) as { status: string; reason: string | null };
    expect(data401.status).toBe('failed');
    expect(data401.reason).toContain('api.minimaxi.com');
    expect(data401.reason).toContain('api.minimax.io');
    expect(data401.reason).toContain('x-api-key');

    const s2 = bootServer();
    const createRes2 = await req(s2.app, 'POST', `/api/teams/${s2.team.id}/providers`, {
      providerId: 'minimax-cn',
      label: 'MiniMax (China)',
      api: 'anthropic-messages',
      baseUrl: 'https://api.minimaxi.com/anthropic',
      apiKey: MINIMAX_KEY,
      models: [{ id: 'MiniMax-M2.7', name: 'MiniMax-M2.7' }],
    });
    const created2 = (await createRes2.json()) as { id: string };
    stubAnthropicFetch(402, {
      error: { type: 'billing_error', message: 'insufficient balance (1008)' },
    });
    const res402 = await req(
      s2.app,
      'POST',
      `/api/teams/${s2.team.id}/providers/${created2.id}/test`,
      { modelId: 'MiniMax-M2.7' },
    );
    const data402 = (await res402.json()) as { status: string; reason: string | null };
    expect(data402.status).toBe('failed');
    expect(data402.reason).toContain('1008');
    expect(data402.reason).toContain('Coding Plan');
  });
});
