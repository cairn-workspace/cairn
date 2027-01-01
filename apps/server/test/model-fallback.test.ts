import { afterEach, describe, expect, test } from 'vitest';
import {
  isGitFailure,
  isProviderAuthOutcome,
  isProviderFailure,
  modelKey,
  ranModel,
  recordProviderOutcome,
} from '../src/accounts/providers/model-fallback.js';
import {
  DEGRADED_AFTER_FAILURES,
  OPEN_AFTER_FAILURES,
  providerHealth,
} from '../src/accounts/providers/provider-health.js';

afterEach(() => {
  providerHealth.reset();
});

describe('model-fallback helpers and outcome classification', () => {
  test('modelKey joins provider and modelId with a slash', () => {
    expect(modelKey({ provider: 'anthropic', modelId: 'claude-sonnet-4' })).toBe(
      'anthropic/claude-sonnet-4',
    );
  });

  test('isGitFailure matches trimmed git subcommand errors only', () => {
    expect(isGitFailure('git push failed (exit 128)')).toBe(true);
    expect(isGitFailure('  git rev-parse failed (not a git repo)  ')).toBe(true);
    expect(isGitFailure('git failed (missing subcommand)')).toBe(false);
    expect(isGitFailure('429 rate limit exceeded')).toBe(false);
  });

  test('ranModel resolves step ranModel, then fallback model, then agent defaults', () => {
    expect(
      ranModel(
        { provider: 'agent-p', modelId: 'agent-m' },
        {
          ranModel: { provider: 'ran-p', modelId: 'ran-m' },
          fallback: { model: { provider: 'fb-p', modelId: 'fb-m' } },
        },
      ),
    ).toEqual({ provider: 'ran-p', modelId: 'ran-m' });

    expect(
      ranModel(
        { provider: 'agent-p', modelId: 'agent-m' },
        {
          ranModel: null,
          fallback: { model: { provider: 'fb-p', modelId: 'fb-m' } },
        },
      ),
    ).toEqual({ provider: 'fb-p', modelId: 'fb-m' });

    expect(
      ranModel(
        { provider: 'agent-p', modelId: 'agent-m' },
        { ranModel: null, fallback: { model: null } },
      ),
    ).toEqual({ provider: 'agent-p', modelId: 'agent-m' });

    expect(ranModel(null, { ranModel: null, fallback: null })).toEqual({
      provider: null,
      modelId: null,
    });
  });

  test('isProviderAuthOutcome requires failed status and distinguishes git vs auth failures', () => {
    expect(
      isProviderAuthOutcome({
        status: 'success',
        failureCode: 'auth',
        errorMessage: 'invalid_api_key',
      }),
    ).toBe(false);

    expect(
      isProviderAuthOutcome({
        status: 'failed',
        failureCode: 'auth',
        errorMessage: 'opaque failure',
      }),
    ).toBe(true);

    expect(
      isProviderAuthOutcome({
        status: 'failed',
        errorMessage: 'invalid_api_key',
      }),
    ).toBe(true);

    expect(
      isProviderAuthOutcome({
        status: 'failed',
        errorMessage: 'git fetch failed (authentication_failed)',
      }),
    ).toBe(false);

    expect(
      isProviderAuthOutcome({
        status: 'failed',
        errorMessage: 'ReferenceError: x is not defined',
      }),
    ).toBe(false);
  });

  test('isProviderFailure covers status, quotaBlock, git exclusion, and every failure kind', () => {
    expect(
      isProviderFailure({
        status: 'success',
        failureCode: 'auth',
        errorMessage: '429 rate limit exceeded',
        quotaBlock: {
          kind: 'quota',
          providerId: 'openai',
          retryAfterMs: 1000,
          reason: 'rate limited',
        },
      }),
    ).toBe(false);

    expect(
      isProviderFailure({
        status: 'failed',
        errorMessage: 'unrelated error',
        quotaBlock: {
          kind: 'quota',
          providerId: 'openai',
          retryAfterMs: 1000,
          reason: 'rate limited',
        },
      }),
    ).toBe(true);

    expect(
      isProviderFailure({
        status: 'failed',
        errorMessage: 'git push failed (429 rate limit exceeded)',
      }),
    ).toBe(false);

    expect(
      isProviderFailure({
        status: 'failed',
        errorMessage: '429 Too Many Requests: rate limit exceeded',
      }),
    ).toBe(true);

    expect(
      isProviderFailure({
        status: 'failed',
        errorMessage: '529 overloaded_error: server is overloaded',
      }),
    ).toBe(true);

    expect(
      isProviderFailure({
        status: 'failed',
        errorMessage: 'fetch failed: ECONNRESET',
      }),
    ).toBe(true);

    expect(
      isProviderFailure({
        status: 'failed',
        errorMessage: 'invalid_api_key',
      }),
    ).toBe(true);

    expect(
      isProviderFailure({
        status: 'failed',
        errorMessage: 'HTTP 502 Bad Gateway',
      }),
    ).toBe(true);

    expect(
      isProviderFailure({
        status: 'failed',
        errorMessage: 'ReferenceError: x is not defined',
      }),
    ).toBe(false);
  });

  test('recordProviderOutcome ignores null teamId/provider and updates circuit breaker accurately', () => {
    recordProviderOutcome(null, 'relay-x', { status: 'failed', failureCode: 'auth' }, false);
    recordProviderOutcome('team-x', null, { status: 'failed', failureCode: 'auth' }, false);
    expect(providerHealth.state('null/relay-x')).toBe('healthy');
    expect(providerHealth.state('team-x/null')).toBe('healthy');

    for (let i = 0; i < DEGRADED_AFTER_FAILURES; i++) {
      recordProviderOutcome(
        'team-x',
        'relay-x',
        { status: 'failed', errorMessage: '429 rate limit exceeded' },
        false,
      );
    }
    expect(providerHealth.state('team-x/relay-x')).toBe('degraded');

    recordProviderOutcome('team-x', 'relay-x', { status: 'success' }, true);
    expect(providerHealth.state('team-x/relay-x')).toBe('degraded');

    recordProviderOutcome('team-x', 'relay-x', { status: 'success' }, false);
    expect(providerHealth.state('team-x/relay-x')).toBe('healthy');

    for (let i = 0; i < OPEN_AFTER_FAILURES - 1; i++) {
      recordProviderOutcome(
        'team-x',
        'relay-x',
        { status: 'failed', errorMessage: 'ReferenceError: boom' },
        false,
      );
    }
    expect(providerHealth.state('team-x/relay-x')).toBe('healthy');
  });
});
