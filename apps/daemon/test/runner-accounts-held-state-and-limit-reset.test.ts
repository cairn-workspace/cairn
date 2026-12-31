import type { LimitResetOptions, LimitResetResult } from '@botiverse/oar';
import { describe, expect, test, vi } from 'vitest';
import { heldAccountState } from '../src/engine/oar/runner-accounts/held-state.js';
import {
  AccountLimitResetRefusalError,
  classifyAccountChangeRefusal,
  parseProbedLimitResets,
  redeemRunnerAccountLimitReset,
} from '../src/engine/oar/runner-accounts/limit-reset.js';
import { AccountQuotaRefreshRefusalError } from '../src/engine/oar/runner-accounts/quota-refresh.js';
import {
  AccountStillSignedInError,
  type RunnerAccountRuntime,
  type StoredAccountMeta,
} from '../src/engine/oar/runner-accounts/types.js';

const META_WITH_IDENTITY: StoredAccountMeta = {
  id: 'acct-1',
  label: 'Work',
  paused: false,
  lastIdentity: 'dev@example.com',
};

const META_WITHOUT_IDENTITY: StoredAccountMeta = {
  id: 'acct-2',
  label: 'Personal',
  paused: false,
};

describe('heldAccountState', () => {
  test('holds signed-in and limited states when probed is unknown and installation did not answer', () => {
    expect(
      heldAccountState({
        probed: 'unknown',
        previous: 'signed-in',
        meta: undefined,
        installation: null,
        disableHostProbes: false,
      }),
    ).toBe('signed-in');

    expect(
      heldAccountState({
        probed: 'unknown',
        previous: 'limited',
        meta: undefined,
        installation: 'not-an-object',
        disableHostProbes: false,
      }),
    ).toBe('limited');

    expect(
      heldAccountState({
        probed: 'unknown',
        previous: 'signed-in',
        meta: undefined,
        installation: { kind: 'available', code: 'ok' },
        disableHostProbes: false,
      }),
    ).toBe('signed-in');

    expect(
      heldAccountState({
        probed: 'unknown',
        previous: 'signed-in',
        meta: undefined,
        installation: { kind: 'not_found', code: 'readiness_failed' },
        disableHostProbes: false,
      }),
    ).toBe('signed-in');
  });

  test('returns null when probed is known, host probes disabled, or installation answered conclusively', () => {
    expect(
      heldAccountState({
        probed: 'signed-out',
        previous: 'signed-in',
        meta: META_WITH_IDENTITY,
        installation: null,
        disableHostProbes: false,
      }),
    ).toBeNull();

    expect(
      heldAccountState({
        probed: 'unknown',
        previous: 'signed-in',
        meta: META_WITH_IDENTITY,
        installation: null,
        disableHostProbes: true,
      }),
    ).toBeNull();

    expect(
      heldAccountState({
        probed: 'unknown',
        previous: 'signed-in',
        meta: META_WITH_IDENTITY,
        installation: { kind: 'not_found', code: 'missing_binary' },
        disableHostProbes: false,
      }),
    ).toBeNull();
  });

  test('falls back to signed-in only when previous is undefined and meta has lastIdentity', () => {
    expect(
      heldAccountState({
        probed: 'unknown',
        previous: undefined,
        meta: META_WITH_IDENTITY,
        installation: null,
        disableHostProbes: false,
      }),
    ).toBe('signed-in');

    expect(
      heldAccountState({
        probed: 'unknown',
        previous: undefined,
        meta: META_WITHOUT_IDENTITY,
        installation: null,
        disableHostProbes: false,
      }),
    ).toBeNull();

    expect(
      heldAccountState({
        probed: 'unknown',
        previous: 'signed-out',
        meta: META_WITH_IDENTITY,
        installation: null,
        disableHostProbes: false,
      }),
    ).toBeNull();
  });
});

describe('classifyAccountChangeRefusal', () => {
  test('maps known refusal error classes and defaults unknown errors to not-applied', () => {
    expect(classifyAccountChangeRefusal(new AccountStillSignedInError('still signed in'))).toBe(
      'still-signed-in',
    );
    expect(
      classifyAccountChangeRefusal(
        new AccountLimitResetRefusalError('consent-required', 'need ok'),
      ),
    ).toBe('consent-required');
    expect(
      classifyAccountChangeRefusal(
        new AccountQuotaRefreshRefusalError('quota-rate-limited', 'cooling down'),
      ),
    ).toBe('quota-rate-limited');
    expect(classifyAccountChangeRefusal(new Error('other'))).toBe('not-applied');
    expect(classifyAccountChangeRefusal('raw')).toBe('not-applied');
  });
});

describe('parseProbedLimitResets', () => {
  test('rejects invalid payloads and invalid available counts', () => {
    expect(parseProbedLimitResets(null)).toBeUndefined();
    expect(parseProbedLimitResets('bad')).toBeUndefined();
    expect(parseProbedLimitResets({ available: '1' })).toBeUndefined();
    expect(parseProbedLimitResets({ available: Number.NaN })).toBeUndefined();
    expect(parseProbedLimitResets({ available: -1 })).toBeUndefined();
    expect(parseProbedLimitResets({ available: 0 })).toEqual({ available: 0 });
    expect(parseProbedLimitResets({ available: 2.9, resets: 'not-array' })).toEqual({
      available: 2,
    });
  });

  test('normalizes valid reset rows, filters malformed ones, and parses numeric/ISO expiresAt', () => {
    const iso = '2026-12-30T12:00:00.000Z';
    const result = parseProbedLimitResets({
      available: 3,
      resets: [
        null,
        'bad-row',
        { id: '', status: 'available' },
        { id: '   ', status: 'available' },
        { id: 123, status: 'available' },
        {
          id: '  r-1  ',
          status: 'available',
          title: '  Five hour  ',
          expiresAt: iso,
        },
        {
          id: 'r-2',
          status: 'not-a-valid-status',
          title: '   ',
          expiresAt: 0,
        },
        {
          id: 'r-3',
          status: 'redeemed',
          expiresAt: 1234.9,
        },
        {
          id: 'r-4',
          status: 'redeemed',
          expiresAt: -5,
        },
        {
          id: 'r-5',
          status: 'available',
          expiresAt: 'not-a-date',
        },
        {
          id: 'r-6',
          status: 'available',
          expiresAt: '1969-12-31T23:59:59.000Z',
        },
        {
          id: 'r-7',
          status: 'available',
          expiresAt: '   ',
        },
      ],
    });

    expect(result).toEqual({
      available: 3,
      resets: [
        { id: 'r-1', status: 'available', title: 'Five hour', expiresAt: Date.parse(iso) },
        { id: 'r-2', status: 'unknown', expiresAt: 0 },
        { id: 'r-3', status: 'redeemed', expiresAt: 1234 },
        { id: 'r-4', status: 'redeemed' },
        { id: 'r-5', status: 'available' },
        { id: 'r-6', status: 'available' },
        { id: 'r-7', status: 'available' },
      ],
    });

    expect('title' in (result?.resets?.[1] ?? {})).toBe(false);
    expect('expiresAt' in (result?.resets?.[3] ?? {})).toBe(false);
    expect('resets' in (parseProbedLimitResets({ available: 1, resets: [null] }) ?? {})).toBe(
      false,
    );
  });
});

describe('redeemRunnerAccountLimitReset', () => {
  const availableRuntime = (
    redeemLimitReset: RunnerAccountRuntime['redeemLimitReset'],
  ): RunnerAccountRuntime => ({
    installation: async () => ({
      kind: 'available',
      via: 'executable',
      command: '/usr/local/bin/codex',
      version: '0.100.0',
    }),
    redeemLimitReset,
  });

  test('rejects missing account, missing redeem hook, or unavailable installation', async () => {
    const owner = {};
    await expect(
      redeemRunnerAccountLimitReset(
        {
          owner,
          accountExists: false,
          runtime: availableRuntime(async () => ({ kind: 'reset' })),
          env: {},
          timeoutMs: 1000,
        },
        'codex',
        'acct-1',
        { idempotencyKey: 'k-missing' },
      ),
    ).rejects.toMatchObject({ refusal: 'not-applied' });

    await expect(
      redeemRunnerAccountLimitReset(
        {
          owner,
          accountExists: true,
          runtime: { installation: async () => ({ kind: 'not_found' }) },
          env: {},
          timeoutMs: 1000,
        },
        'codex',
        'acct-1',
        { idempotencyKey: 'k-no-fn' },
      ),
    ).rejects.toMatchObject({ refusal: 'not-applied' });

    await expect(
      redeemRunnerAccountLimitReset(
        {
          owner,
          accountExists: true,
          runtime: { redeemLimitReset: async () => ({ kind: 'reset' }) },
          env: {},
          timeoutMs: 1000,
        },
        'codex',
        'acct-1',
        { idempotencyKey: 'k-no-inst-fn' },
      ),
    ).rejects.toMatchObject({ refusal: 'not-applied' });

    await expect(
      redeemRunnerAccountLimitReset(
        {
          owner,
          accountExists: true,
          runtime: {
            installation: async () => ({ kind: 'not_found' }),
            redeemLimitReset: async () => ({ kind: 'reset' }),
          },
          env: {},
          timeoutMs: 1000,
        },
        'codex',
        'acct-1',
        { idempotencyKey: 'k-not-found' },
      ),
    ).rejects.toMatchObject({ refusal: 'not-applied' });
  });

  test('coalesces concurrent in-flight requests and omits resetId when undefined', async () => {
    const owner = {};
    let resolveRedeem!: (value: LimitResetResult) => void;
    const redeemSpy = vi.fn(
      (_inst: unknown, _opts: LimitResetOptions) =>
        new Promise<LimitResetResult>((resolve) => {
          resolveRedeem = resolve;
        }),
    );
    const ctx = {
      owner,
      accountExists: true,
      runtime: availableRuntime(redeemSpy),
      env: { TEST_ENV: '1' },
      timeoutMs: 5000,
    };

    const p1 = redeemRunnerAccountLimitReset(ctx, 'codex', 'acct-1', {
      idempotencyKey: 'inflight-key',
    });
    const p2 = redeemRunnerAccountLimitReset(ctx, 'codex', 'acct-1', {
      idempotencyKey: 'inflight-key',
    });

    await vi.waitFor(() => {
      expect(redeemSpy).toHaveBeenCalledTimes(1);
    });
    resolveRedeem({ kind: 'already_redeemed' });
    await Promise.all([p1, p2]);

    expect(redeemSpy).toHaveBeenCalledTimes(1);
    const opts = redeemSpy.mock.calls[0]?.[1];
    expect(opts !== undefined && 'resetId' in opts).toBe(false);

    await redeemRunnerAccountLimitReset(ctx, 'codex', 'acct-1', {
      idempotencyKey: 'inflight-key',
    });
    expect(redeemSpy).toHaveBeenCalledTimes(1);
  });

  test('maps all refusal result variants and clears inFlight on failure', async () => {
    const owner = {};
    const cases: Array<{ result: LimitResetResult; refusal: string }> = [
      { result: { kind: 'no_reset' }, refusal: 'no-reset' },
      { result: { kind: 'nothing_to_reset' }, refusal: 'no-reset' },
      { result: { kind: 'unsupported', reason: 'consent_required' }, refusal: 'consent-required' },
      { result: { kind: 'unsupported', reason: 'capability_unavailable' }, refusal: 'not-applied' },
      {
        result: { kind: 'reauth_required', reason: 'credentials_rejected' },
        refusal: 'not-applied',
      },
      { result: { kind: 'not_attempted', reason: 'deadline' }, refusal: 'not-applied' },
      { result: { kind: 'unknown' }, refusal: 'not-applied' },
    ];

    for (let i = 0; i < cases.length; i += 1) {
      const entry = cases[i]!;
      const redeemSpy = vi.fn(async (_inst: unknown, _opts: LimitResetOptions) => entry.result);
      await expect(
        redeemRunnerAccountLimitReset(
          {
            owner,
            accountExists: true,
            runtime: availableRuntime(redeemSpy),
            env: {},
            timeoutMs: 1000,
          },
          'codex',
          'acct-1',
          { idempotencyKey: `case-${i}`, resetId: 'r-1' },
        ),
      ).rejects.toMatchObject({ refusal: entry.refusal });
      expect(redeemSpy.mock.calls[0]?.[1]).toMatchObject({ resetId: 'r-1' });
    }
  });
});
