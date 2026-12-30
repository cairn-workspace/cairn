import { afterEach, describe, expect, test } from 'vitest';
import {
  clearAccountModelIneligibility,
  isAccountModelIneligible,
  isModelConfirmationMismatchError,
  markAccountModelIneligible,
} from '../src/machines/account-model-ineligibility.js';

const SIX_HOURS_MS = 6 * 60 * 60_000;

afterEach(() => {
  clearAccountModelIneligibility();
});

describe('isModelConfirmationMismatchError', () => {
  test('returns false for non-record payloads and unrelated records', () => {
    expect(isModelConfirmationMismatchError(null)).toBe(false);
    expect(isModelConfirmationMismatchError(undefined)).toBe(false);
    expect(isModelConfirmationMismatchError('model_mismatch')).toBe(false);
    expect(isModelConfirmationMismatchError(42)).toBe(false);
    expect(isModelConfirmationMismatchError(['model_mismatch'])).toBe(false);
    expect(isModelConfirmationMismatchError({ code: 'other', message: 'rate limited' })).toBe(
      false,
    );
  });

  test('matches structured code, failure, reason, and text fields independently', () => {
    expect(isModelConfirmationMismatchError({ code: 'model_confirmation_failed' })).toBe(true);
    expect(isModelConfirmationMismatchError({ failure: 'model_confirmation_failed' })).toBe(true);
    expect(isModelConfirmationMismatchError({ reason: 'model_mismatch' })).toBe(true);
    expect(
      isModelConfirmationMismatchError({ reason: 'Provider could not confirm model selection' }),
    ).toBe(true);
    expect(isModelConfirmationMismatchError({ message: 'MODEL_MISMATCH on session' })).toBe(true);
    expect(isModelConfirmationMismatchError({ error: 'Could not confirm model claude-opus' })).toBe(
      true,
    );
  });
});

describe('account model ineligibility TTL and scoping', () => {
  test('normalizes model names, falls back to quota group when model is omitted, and expires at exact TTL boundary', () => {
    const t0 = 1_700_000_000_000;

    expect(
      isAccountModelIneligible({
        machineId: 'm1',
        vendor: 'claude',
        accountId: 'a1',
        model: 'claude-sonnet-4-6',
        now: t0,
      }),
    ).toBe(false);

    markAccountModelIneligible({
      machineId: 'm1',
      vendor: 'claude',
      accountId: 'a1',
      model: '  Claude-Sonnet-4-6  ',
      now: t0,
    });

    expect(
      isAccountModelIneligible({
        machineId: 'm1',
        vendor: 'claude',
        accountId: 'a1',
        model: 'claude-sonnet-4-6',
        now: t0 + SIX_HOURS_MS - 1,
      }),
    ).toBe(true);

    expect(
      isAccountModelIneligible({
        machineId: 'm1',
        vendor: 'claude',
        accountId: 'a1',
        model: 'claude-sonnet-4-6',
        now: t0 + SIX_HOURS_MS,
      }),
    ).toBe(false);

    expect(
      isAccountModelIneligible({
        machineId: 'm1',
        vendor: 'claude',
        accountId: 'a1',
        model: 'claude-sonnet-4-6',
        now: t0 + 1,
      }),
    ).toBe(false);

    markAccountModelIneligible({
      machineId: 'm1',
      vendor: 'claude',
      accountId: 'a1',
      model: undefined,
      now: t0,
    });
    expect(
      isAccountModelIneligible({
        machineId: 'm1',
        vendor: 'claude',
        accountId: 'a1',
        model: '   ',
        now: t0 + 1000,
      }),
    ).toBe(true);
  });

  test('clearAccountModelIneligibility respects machineId, vendor, and accountId filters', () => {
    const t0 = 1_700_000_000_000;
    const entries = [
      { machineId: 'm1', vendor: 'claude' as const, accountId: 'a1', model: 'sonnet' },
      { machineId: 'm1', vendor: 'claude' as const, accountId: 'a2', model: 'sonnet' },
      { machineId: 'm1', vendor: 'codex' as const, accountId: 'a1', model: 'gpt-5' },
      { machineId: 'm2', vendor: 'claude' as const, accountId: 'a1', model: 'sonnet' },
    ];
    for (const e of entries) {
      markAccountModelIneligible({ ...e, now: t0 });
    }

    clearAccountModelIneligibility({ machineId: 'm2' });
    expect(isAccountModelIneligible({ ...entries[3]!, now: t0 + 1 })).toBe(false);
    expect(isAccountModelIneligible({ ...entries[0]!, now: t0 + 1 })).toBe(true);
    expect(isAccountModelIneligible({ ...entries[1]!, now: t0 + 1 })).toBe(true);
    expect(isAccountModelIneligible({ ...entries[2]!, now: t0 + 1 })).toBe(true);

    clearAccountModelIneligibility({ vendor: 'codex' });
    expect(isAccountModelIneligible({ ...entries[2]!, now: t0 + 1 })).toBe(false);
    expect(isAccountModelIneligible({ ...entries[0]!, now: t0 + 1 })).toBe(true);
    expect(isAccountModelIneligible({ ...entries[1]!, now: t0 + 1 })).toBe(true);

    clearAccountModelIneligibility({ accountId: 'a2' });
    expect(isAccountModelIneligible({ ...entries[1]!, now: t0 + 1 })).toBe(false);
    expect(isAccountModelIneligible({ ...entries[0]!, now: t0 + 1 })).toBe(true);

    clearAccountModelIneligibility();
    expect(isAccountModelIneligible({ ...entries[0]!, now: t0 + 1 })).toBe(false);
  });
});
