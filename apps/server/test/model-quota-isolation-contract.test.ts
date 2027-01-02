import { afterEach, describe, expect, test } from 'vitest';
import {
  getModelLiveness,
  invalidateRelayCatalogCache,
  noteModelFailure,
} from '../src/accounts/providers/model-liveness.js';
import {
  clearAccountModelIneligibility,
  isAccountModelIneligible,
  markAccountModelIneligible,
} from '../src/machines/account-model-ineligibility.js';

const QUOTA_FAILURE_EVIDENCE = [
  { failure: 'quota', reason: 'You exceeded your current quota' },
  { failure: 'rate_limit', reason: '429 Too Many Requests' },
  { failure: 'rate_limit_exhausted', reason: 'Resource has been exhausted (e.g. check quota).' },
  { failure: 'rate_limited', reason: 'Quota exceeded for quota metric' },
  { failure: 'spend_limit', reason: 'Monthly spend limit reached' },
  { failure: 'billing', reason: 'Insufficient credits' },
] as const;

const SIBLING_MODELS = ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite'] as const;
const ROTATED_PROVIDERS = ['google', 'google-2', 'google-3'] as const;

afterEach(() => {
  invalidateRelayCatalogCache('team-iso');
  clearAccountModelIneligibility();
});

describe('L0 contract tests: single-model quota failure isolation', () => {
  test('quota and rate-limit failures on one model never mark that model or sibling usable models dead', () => {
    for (const evidence of QUOTA_FAILURE_EVIDENCE) {
      noteModelFailure(
        { teamId: 'team-iso', provider: 'google', modelId: SIBLING_MODELS[0] },
        evidence,
      );
      for (const providerId of ROTATED_PROVIDERS) {
        for (const modelId of SIBLING_MODELS) {
          expect(getModelLiveness('team-iso', providerId, modelId)).not.toBe('dead');
        }
      }
    }
  });

  test('model_unavailable isolates only the failed (provider, model) pair without hiding sibling models or rotated providers', () => {
    noteModelFailure(
      { teamId: 'team-iso', provider: 'google', modelId: 'gemini-2.5-pro' },
      { failure: 'model_unavailable', reason: 'models/gemini-2.5-pro is not found' },
    );

    expect(getModelLiveness('team-iso', 'google', 'gemini-2.5-pro')).toBe('dead');
    expect(getModelLiveness('team-iso', 'google', 'gemini-2.5-flash')).not.toBe('dead');
    expect(getModelLiveness('team-iso', 'google', 'gemini-2.5-flash-lite')).not.toBe('dead');
    expect(getModelLiveness('team-iso', 'google-2', 'gemini-2.5-pro')).not.toBe('dead');
    expect(getModelLiveness('team-iso', 'google-3', 'gemini-2.5-pro')).not.toBe('dead');
  });

  test('account model ineligibility isolates a single failed model without hiding sibling models on the same account', () => {
    const t0 = 1_750_000_000_000;
    markAccountModelIneligible({
      machineId: 'm1',
      vendor: 'antigravity',
      accountId: 'acct-a',
      model: 'gemini-2.5-pro',
      now: t0,
    });

    expect(
      isAccountModelIneligible({
        machineId: 'm1',
        vendor: 'antigravity',
        accountId: 'acct-a',
        model: 'gemini-2.5-pro',
        now: t0 + 1_000,
      }),
    ).toBe(true);

    for (const sibling of ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'claude-sonnet-5-6']) {
      expect(
        isAccountModelIneligible({
          machineId: 'm1',
          vendor: 'antigravity',
          accountId: 'acct-a',
          model: sibling,
          now: t0 + 1_000,
        }),
      ).toBe(false);
    }

    expect(
      isAccountModelIneligible({
        machineId: 'm1',
        vendor: 'antigravity',
        accountId: 'acct-b',
        model: 'gemini-2.5-pro',
        now: t0 + 1_000,
      }),
    ).toBe(false);
  });
});
