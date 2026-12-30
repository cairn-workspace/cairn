import { afterAll, describe, expect, test } from 'vitest';
import { batchImportApiKeys } from '../src/accounts/providers/batch-import.js';
import { createProvider, openProviderKey } from '../src/accounts/providers/providers.js';
import { bootServer, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
afterAll(() => {
  for (const s of servers) s.dispose();
});

const tok = (...parts: string[]) => parts.join('-');

describe('provider batch import', () => {
  test('imports valid keys, marks existing & in-batch duplicates, and marks invalid keys', async () => {
    const s = bootServer();
    servers.push(s);
    const deps = { db: s.db, box: s.secretBox };

    const existingOpenai = tok('sk', 'proj', 'existing00001');
    const freshAnthropic = tok('sk', 'ant', 'freshkey00002');
    const freshDeepseek = tok('sk', 'deepseek00003');
    const rejectedXai = tok('xai', 'badkey0000004');

    createProvider(deps, {
      teamId: s.team.id,
      createdBy: s.user.id,
      body: {
        providerId: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        api: 'openai-responses',
        apiKey: existingOpenai,
      },
    });

    const rawText = [
      `OPENAI_API_KEY=${existingOpenai}`,
      `ANTHROPIC_API_KEY=${freshAnthropic}`,
      `${freshAnthropic}`,
      `DEEPSEEK_API_KEY=${freshDeepseek}`,
      `${rejectedXai}`,
      'UNKNOWN_TOKEN=not-a-known-vendor-key-12345',
    ].join('\n');

    const result = await batchImportApiKeys(deps, {
      teamId: s.team.id,
      createdBy: s.user.id,
      rawText,
      validate: true,
      verifyKey: async ({ vendor, apiKey }) => {
        if (vendor === 'xai' && apiKey === rejectedXai) {
          return { ok: false, reason: 'Invalid API key (401)' };
        }
        return { ok: true };
      },
    });

    expect(result.summary).toEqual({ added: 2, duplicate: 2, invalid: 2 });
    expect(result.items.map((i) => i.status)).toEqual([
      'duplicate',
      'added',
      'duplicate',
      'added',
      'invalid',
      'invalid',
    ]);
    expect(result.items[0]?.reason).toBe('already-exists');
    expect(result.items[2]?.reason).toBe('duplicate-in-batch');
    expect(result.items[4]?.reason).toBe('Invalid API key (401)');
    expect(result.items[5]?.reason).toBe('unknown-vendor');
    expect(openProviderKey(deps, s.team.id, 'anthropic')?.apiKey).toBe(freshAnthropic);
    expect(openProviderKey(deps, s.team.id, 'deepseek')?.apiKey).toBe(freshDeepseek);
  });

  test('allocates suffixed providerId when vendor id is occupied by a different key and exposes HTTP route', async () => {
    const s = bootServer();
    servers.push(s);
    const deps = { db: s.db, box: s.secretBox };

    const firstOpenai = tok('sk', 'proj', 'firstkey00001');
    const secondOpenai = tok('sk', 'proj', 'secondkey0002');

    createProvider(deps, {
      teamId: s.team.id,
      createdBy: s.user.id,
      body: {
        providerId: 'openai',
        label: 'OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        api: 'openai-responses',
        apiKey: firstOpenai,
      },
    });

    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers/batch-import`, {
      rawText: `OPENAI_API_KEY=${secondOpenai}`,
      validate: false,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summary: { added: number; duplicate: number; invalid: number };
      items: Array<{ status: string; providerId: string | null }>;
    };
    expect(body.summary).toEqual({ added: 1, duplicate: 0, invalid: 0 });
    expect(body.items[0]?.status).toBe('added');
    expect(body.items[0]?.providerId).toBe('openai-2');
    expect(openProviderKey(deps, s.team.id, 'openai-2')?.apiKey).toBe(secondOpenai);
  });
});
