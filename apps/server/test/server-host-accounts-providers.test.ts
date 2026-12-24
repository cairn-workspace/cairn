import { describe, expect, test } from 'vitest';
import { resolveActiveServerPiProviders } from '../src/services/machines/server-host-accounts-providers.js';
import type {
  ServerHostVendor,
  StoredVendorState,
} from '../src/services/machines/server-host-accounts-types.js';

function emptyVendors(): Record<ServerHostVendor, StoredVendorState> {
  return {
    codex: { activeAccountId: null, order: [], accounts: {} },
    copilot: { activeAccountId: null, order: [], accounts: {} },
    xai: { activeAccountId: null, order: [], accounts: {} },
  };
}

describe('resolveActiveServerPiProviders', () => {
  test('skips paused, rate-limited, cooldown, and unconfigured accounts', () => {
    const vendors = emptyVendors();
    const now = 1_700_000_000_000;
    vendors.codex = {
      activeAccountId: 'acct_paused',
      order: ['acct_paused'],
      accounts: {
        acct_paused: { id: 'acct_paused', label: 'Paused', paused: true },
      },
    };
    vendors.copilot = {
      activeAccountId: 'acct_limited',
      order: ['acct_limited'],
      accounts: {
        acct_limited: {
          id: 'acct_limited',
          label: 'Limited',
          paused: false,

          limitedUntil: now + 60_000,
        },
      },
    };

    const result = resolveActiveServerPiProviders({
      vendors,
      now,
      accountPaths: (_v, id) => ({
        authPath: `/tmp/${id}/auth.json`,
        modelsPath: `/tmp/${id}/models.json`,
      }),
      readCachedJsonRecord: () => ({}),
    });
    expect(result).toEqual([]);
  });

  test('projects configured active account with overrides and deterministic fingerprint', () => {
    const vendors = emptyVendors();
    const now = 1_700_000_000_000;
    vendors.codex = {
      activeAccountId: 'acct_live',
      order: ['acct_live'],
      accounts: {
        acct_live: { id: 'acct_live', label: 'Work OpenAI', paused: false },
      },
    };

    const result = resolveActiveServerPiProviders({
      vendors,
      now,
      accountPaths: (_v, id) => ({
        authPath: `/tmp/${id}/auth.json`,
        modelsPath: `/tmp/${id}/models.json`,
      }),
      readCachedJsonRecord: (filePath) => {
        if (filePath.endsWith('auth.json')) {
          return {
            'openai-codex': { type: 'oauth', access: 'tok_live', expires: now + 3_600_000 },
          };
        }
        return {
          providers: {
            'openai-codex': {
              baseUrl: 'https://proxy.example.com/v1',
              authHeader: false,
            },
          },
        };
      },
    });

    expect(result).toHaveLength(1);
    expect(result[0]?.vendor).toBe('codex');
    expect(result[0]?.accountId).toBe('acct_live');
    expect(result[0]?.baseUrl).toBe('https://proxy.example.com/v1');
    expect(result[0]?.authHeader).toBe(false);
    expect(result[0]?.credentialFingerprint).toHaveLength(12);
  });
});
