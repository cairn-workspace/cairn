import { describe, expect, it } from 'vitest';
import {
  modelSourceVendor,
  storedSubscriptionModelsSchema,
  testSubscriptionModelBodySchema,
} from '../src/models/subscription-models.js';

describe('subscription-models', () => {
  it('validates testSubscriptionModelBodySchema strictness and length bounds', () => {
    expect(testSubscriptionModelBodySchema.parse({ model: 'claude-sonnet-4-6' })).toEqual({
      model: 'claude-sonnet-4-6',
    });
    expect(testSubscriptionModelBodySchema.parse({ model: 'm'.repeat(256) }).model.length).toBe(
      256,
    );

    expect(testSubscriptionModelBodySchema.safeParse({ model: '' }).success).toBe(false);
    expect(testSubscriptionModelBodySchema.safeParse({ model: 'm'.repeat(257) }).success).toBe(
      false,
    );
    expect(
      testSubscriptionModelBodySchema.safeParse({ model: 'claude-sonnet-4-6', extra: true })
        .success,
    ).toBe(false);
  });

  it('validates storedSubscriptionModelsSchema partial vendor records and strict entry shape', () => {
    expect(
      storedSubscriptionModelsSchema.parse({
        claude: { models: ['claude-sonnet-4-6'], updatedAt: 1_700_000_000_000 },
        codex: { models: [], updatedAt: 0 },
      }),
    ).toEqual({
      claude: { models: ['claude-sonnet-4-6'], updatedAt: 1_700_000_000_000 },
      codex: { models: [], updatedAt: 0 },
    });

    expect(
      storedSubscriptionModelsSchema.safeParse({
        claude: { models: [''], updatedAt: 0 },
      }).success,
    ).toBe(false);
    expect(
      storedSubscriptionModelsSchema.safeParse({
        claude: { models: ['m1'], updatedAt: -1 },
      }).success,
    ).toBe(false);
    expect(
      storedSubscriptionModelsSchema.safeParse({
        claude: { models: ['m1'], updatedAt: 1, extra: true },
      }).success,
    ).toBe(false);
  });

  it('resolves modelSourceVendor across pi, acp wire providers, and harness runtimes', () => {
    expect(modelSourceVendor({ runtime: 'pi', provider: 'anthropic' })).toBeNull();
    expect(modelSourceVendor({ runtime: 'acp', provider: 'acp:claude/claude-sonnet-4-6' })).toBe(
      'claude',
    );
    expect(modelSourceVendor({ runtime: 'acp', provider: 'acp:unknown-agent/model-x' })).toBeNull();
    expect(modelSourceVendor({ runtime: 'acp', provider: 'not-an-acp-wire-model' })).toBeNull();
    expect(modelSourceVendor({ runtime: 'acp' })).toBeNull();

    expect(modelSourceVendor({ runtime: 'claude-code' })).toBe('claude');
    expect(modelSourceVendor({ runtime: 'codex' })).toBe('codex');
    expect(modelSourceVendor({ runtime: 'unknown-runtime' })).toBeNull();
  });
});
