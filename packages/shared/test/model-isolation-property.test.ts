import { describe, expect, test } from 'vitest';
import {
  antigravityQuotaGroupOfModel,
  quotaGatesDispatch,
  quotaWindowMetersModel,
} from '../src/models/account-quota-scope.js';
import {
  evaluateAccountSwitchAvailability,
  isRunnerVendorAccountQuotaBlocked,
  isRunnerVendorAccountUsable,
} from '../src/models/account-switch-eligibility.js';
import {
  maskBatchApiKey,
  parseApiKeyBatchText,
  resolveBatchVendorMeta,
} from '../src/models/api-key-batch.js';

const GEMINI_MODELS = [
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'gemini-2.5-flash-lite',
  'google/gemini-3.1-pro-preview',
  'gemma-4-31b-it',
] as const;

const THIRD_PARTY_MODELS = [
  'claude-sonnet-5-6',
  'claude-opus-5-6',
  'gpt-5.4',
  'o3-mini',
  'anthropic/claude-haiku-5-5',
] as const;

describe('L0 property tests: single-model quota failure isolation', () => {
  test('antigravity quota group holds and exhausted windows never hide sibling usable models in the other group', () => {
    const now = 1_750_000_000_000;
    const futureMs = now + 3_600_000;
    const futureIso = new Date(futureMs).toISOString();

    for (const geminiModel of GEMINI_MODELS) {
      expect(antigravityQuotaGroupOfModel(geminiModel)).toBe('gemini');
      for (const thirdPartyModel of THIRD_PARTY_MODELS) {
        expect(antigravityQuotaGroupOfModel(thirdPartyModel)).toBe('3p');

        const geminiHeldAccount = {
          id: 'acct-1',
          state: 'limited',
          groupHolds: { gemini: { limitedUntil: futureMs } },
          usage: {
            updatedAt: now,
            windows: [
              {
                id: 'gemini-5h',
                scope: { kind: 'models', name: 'Gemini models' },
                usedPercent: 100,
                resetsAt: futureIso,
              },
              {
                id: 'third-party-5h',
                scope: { kind: 'models', name: '3P models' },
                usedPercent: 15,
                resetsAt: futureIso,
              },
            ],
          },
        };

        expect(
          isRunnerVendorAccountQuotaBlocked(geminiHeldAccount, now, {
            vendor: 'antigravity',
            model: geminiModel,
          }),
        ).toBe(true);
        expect(
          isRunnerVendorAccountUsable(geminiHeldAccount, now, {
            vendor: 'antigravity',
            model: geminiModel,
          }),
        ).toBe(false);

        expect(
          isRunnerVendorAccountQuotaBlocked(geminiHeldAccount, now, {
            vendor: 'antigravity',
            model: thirdPartyModel,
          }),
        ).toBe(false);
        expect(
          isRunnerVendorAccountUsable(geminiHeldAccount, now, {
            vendor: 'antigravity',
            model: thirdPartyModel,
          }),
        ).toBe(true);

        const switchAvailability = evaluateAccountSwitchAvailability({
          vendor: 'antigravity',
          model: thirdPartyModel,
          online: true,
          accounts: [{ id: 'acct-current', state: 'signed-in' }, geminiHeldAccount],
          currentAccountId: 'acct-current',
          now,
        });
        expect(switchAvailability.eligibleSpares.map((a) => a.id)).toEqual(['acct-1']);
        expect(switchAvailability.unavailableReason).toBeNull();

        expect(
          quotaWindowMetersModel(
            'antigravity',
            { id: 'gemini-5h', scope: { kind: 'models', name: 'Gemini models' } },
            thirdPartyModel,
          ),
        ).toBe(false);
        expect(
          quotaWindowMetersModel(
            'antigravity',
            { id: 'gemini-5h', scope: { kind: 'models', name: 'Gemini models' } },
            geminiModel,
          ),
        ).toBe(true);
      }
    }
  });

  test('codebuddy single-model quota state never gates sibling usable models', () => {
    const now = 1_750_000_000_000;
    expect(quotaGatesDispatch('codebuddy')).toBe(false);
    const limitedAccount = {
      id: 'cb-1',
      state: 'limited',
      limitedUntil: now + 1_800_000,
      cooldownUntil: now + 900_000,
    };
    for (const model of ['glm-5.4', 'deepseek-v4-pro', 'kimi-k3.1-pro']) {
      expect(
        isRunnerVendorAccountQuotaBlocked(limitedAccount, now, {
          vendor: 'codebuddy',
          model,
        }),
      ).toBe(false);
      expect(
        isRunnerVendorAccountUsable(limitedAccount, now, {
          vendor: 'codebuddy',
          model,
        }),
      ).toBe(true);
    }
  });

  test('Google AI Studio batch import parsing preserves order, redacts middle characters, and targets OpenAI-compatible Gemini endpoint', () => {
    const meta = resolveBatchVendorMeta('google');
    expect(meta).toMatchObject({
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
      api: 'openai-completions',
      authHeader: false,
    });
    expect(meta?.models?.map((m) => m.id)).toContain('gemini-3.5-flash-lite');

    const envKeys = [null, 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_AI_API_KEY'] as const;
    const keys = envKeys.map((_, idx) => ['AIza', `SyPropKey${idx}ABCDEF1234`].join(''));
    const lines = keys.map((k, idx) => (envKeys[idx] ? `${envKeys[idx]}=${k}` : k));
    const parsed = parseApiKeyBatchText(lines.join('\n'));

    expect(parsed).toHaveLength(keys.length);
    for (const [i, key] of keys.entries()) {
      const item = parsed[i];
      expect(item?.vendor).toBe('google');
      expect(item?.invalidReason).toBeNull();
      expect(item?.apiKey).toBe(key);
      expect(item?.maskedKey).toBe(maskBatchApiKey(key));
      expect(item?.maskedKey).not.toBe(key);
    }
  });
});
