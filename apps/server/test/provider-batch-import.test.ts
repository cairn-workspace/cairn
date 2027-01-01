import fc from 'fast-check';
import { afterAll, describe, expect, test } from 'vitest';
import { batchImportApiKeys } from '../src/accounts/providers/batch-import.js';
import { createProvider, openProviderKey } from '../src/accounts/providers/providers.js';
import {
  clearAccountModelIneligibility,
  markAccountModelIneligible,
} from '../src/machines/account-model-ineligibility.js';
import { chooseRunnerVendorAccount } from '../src/machines/runner-account-eligibility.js';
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

  test('imports 9 Google AI Studio keys as google..google-9 with pre-populated free Gemini models', async () => {
    const s = bootServer();
    servers.push(s);
    const deps = { db: s.db, box: s.secretBox };
    const keys = Array.from({ length: 9 }, (_, idx) =>
      ['AI' + 'za', `poolfixture000${idx + 1}`].join('-'),
    );

    const res = await req(s.app, 'POST', `/api/teams/${s.team.id}/providers/batch-import`, {
      rawText: keys.join('\n'),
      validate: false,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      summary: { added: number; duplicate: number; invalid: number };
      items: Array<{ providerId: string | null; status: string }>;
    };
    expect(body.summary).toEqual({ added: 9, duplicate: 0, invalid: 0 });
    expect(body.items.map((item) => item.providerId)).toEqual([
      'google',
      'google-2',
      'google-3',
      'google-4',
      'google-5',
      'google-6',
      'google-7',
      'google-8',
      'google-9',
    ]);
    const ninth = openProviderKey(deps, s.team.id, 'google-9');
    expect(ninth?.apiKey).toBe(keys[8]);
    expect(ninth?.row.models.map((m) => m.id)).toContain('gemini-3.5-flash-lite');
  });

  test('L0 property: marking one model ineligible never blocks sibling usable models on the same account', () => {
    const modelArb = fc.constantFrom(
      'deepseek-v4.1-flash',
      'deepseek-v4-pro',
      'glm-5.3-flash',
      'hy4.1-flash',
    );
    try {
      fc.assert(
        fc.property(
          modelArb,
          modelArb,
          fc.integer({ min: 1_000_000, max: 9_000_000 }),
          (blockedModel, siblingModel, now) => {
            fc.pre(blockedModel.toLowerCase() !== siblingModel.toLowerCase());
            clearAccountModelIneligibility();
            markAccountModelIneligible({
              machineId: 'm-prop',
              vendor: 'codebuddy',
              accountId: 'acct-1',
              model: blockedModel,
              now,
            });
            const vendorAccounts = {
              activeAccountId: 'acct-1',
              accounts: [
                { id: 'acct-1', label: 'Primary', active: true, state: 'signed-in' as const },
              ],
            };
            const blockedPick = chooseRunnerVendorAccount(vendorAccounts, {
              machineId: 'm-prop',
              now: now + 1_000,
              scope: { vendor: 'codebuddy', model: blockedModel },
            });
            const siblingPick = chooseRunnerVendorAccount(vendorAccounts, {
              machineId: 'm-prop',
              now: now + 1_000,
              scope: { vendor: 'codebuddy', model: siblingModel },
            });
            expect(blockedPick).toBeNull();
            expect(siblingPick?.id).toBe('acct-1');
          },
        ),
        { numRuns: 60 },
      );
    } finally {
      clearAccountModelIneligibility();
    }
  });
});
