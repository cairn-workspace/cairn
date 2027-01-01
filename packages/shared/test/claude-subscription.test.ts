import { describe, expect, it } from 'vitest';
import {
  claudeSubscriptionModelSchema,
  claudeSubscriptionSchema,
  claudeSubscriptionTestSchema,
  claudeSubscriptionVerifyResultSchema,
  createClaudeSubscriptionSchema,
  renameClaudeSubscriptionSchema,
} from '../src/models/claude-subscription.js';

const VALID_TOKEN = `sk-ant-oat01-${'A'.repeat(51)}`;

describe('claude-subscription', () => {
  it('enforces strict model schema and CLAUDE_MODEL_ID_PATTERN validation', () => {
    expect(
      claudeSubscriptionModelSchema.parse({
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
      }),
    ).toEqual({ id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' });

    expect(
      claudeSubscriptionModelSchema.safeParse({
        id: 'claude-sonnet-4-6',
        name: 'Claude Sonnet 4.6',
        extra: true,
      }).success,
    ).toBe(false);

    const badModel = claudeSubscriptionModelSchema.safeParse({
      id: '-invalid-leading-dash',
      name: 'Invalid Model',
    });
    expect(badModel.success).toBe(false);
    if (!badModel.success) {
      expect(badModel.error.issues[0]?.message).toBe('Invalid model id');
    }

    expect(
      claudeSubscriptionModelSchema.safeParse({ id: 'claude-sonnet-4-6', name: '' }).success,
    ).toBe(false);
    expect(
      claudeSubscriptionModelSchema.safeParse({
        id: 'claude-sonnet-4-6',
        name: 'x'.repeat(257),
      }).success,
    ).toBe(false);
  });

  it('validates claudeSubscriptionSchema records and kind literal', () => {
    expect(
      claudeSubscriptionSchema.parse({
        id: 'sub-1',
        kind: 'claude-subscription',
        label: 'Work Claude',
        accountName: null,
        expiresAt: null,
        enabled: true,
        enabledAt: 1_700_000_000_000,
        models: null,
        createdAt: 1_700_000_000_000,
      }),
    ).toMatchObject({ id: 'sub-1', kind: 'claude-subscription', models: null });

    expect(
      claudeSubscriptionSchema.safeParse({
        id: 'sub-1',
        kind: 'antigravity-subscription',
        label: 'Wrong Kind',
        expiresAt: null,
        createdAt: 1_700_000_000_000,
      }).success,
    ).toBe(false);
  });

  it('validates createClaudeSubscriptionSchema token prefix, length bounds, trimming, and errors', () => {
    expect(VALID_TOKEN.length).toBe(64);
    expect(
      createClaudeSubscriptionSchema.parse({
        label: '  Personal Pro  ',
        token: `  ${VALID_TOKEN}  `,
        expiresAt: 1_800_000_000_000,
      }),
    ).toEqual({
      label: 'Personal Pro',
      token: VALID_TOKEN,
      expiresAt: 1_800_000_000_000,
    });

    const maxToken = `sk-ant-oat01-${'a'.repeat(4096 - 13)}`;
    expect(
      createClaudeSubscriptionSchema.parse({
        label: 'Max Token',
        token: maxToken,
        expiresAt: null,
      }).token.length,
    ).toBe(4096);

    for (const badToken of [
      `sk-ant-oat01-${'A'.repeat(50)}`,
      `sk-ant-oat01-${'a'.repeat(4097 - 13)}`,
      `sk-ant-api03-${'A'.repeat(51)}`,
      `sk-ant-oat01-${'A'.repeat(50)}!`,
    ]) {
      const parsed = createClaudeSubscriptionSchema.safeParse({
        label: 'Personal',
        token: badToken,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toBe('Invalid credential format');
      }
    }

    expect(
      createClaudeSubscriptionSchema.safeParse({ label: '   ', token: VALID_TOKEN }).success,
    ).toBe(false);
    expect(
      createClaudeSubscriptionSchema.safeParse({ label: 'a'.repeat(101), token: VALID_TOKEN })
        .success,
    ).toBe(false);
    expect(
      createClaudeSubscriptionSchema.safeParse({
        label: 'Personal',
        token: VALID_TOKEN,
        expiresAt: 0,
      }).success,
    ).toBe(false);
    expect(
      createClaudeSubscriptionSchema.safeParse({
        label: 'Personal',
        token: VALID_TOKEN,
        expiresAt: 12.5,
      }).success,
    ).toBe(false);
  });

  it('requires at least one field in renameClaudeSubscriptionSchema', () => {
    const emptyPatch = renameClaudeSubscriptionSchema.safeParse({});
    expect(emptyPatch.success).toBe(false);
    if (!emptyPatch.success) {
      expect(emptyPatch.error.issues[0]?.message).toBe('Nothing to update');
    }

    expect(renameClaudeSubscriptionSchema.parse({ label: ' Renamed ' })).toEqual({
      label: 'Renamed',
    });
    expect(renameClaudeSubscriptionSchema.parse({ models: null })).toEqual({ models: null });
    expect(renameClaudeSubscriptionSchema.parse({ token: VALID_TOKEN })).toEqual({
      token: VALID_TOKEN,
    });
    expect(renameClaudeSubscriptionSchema.parse({ expiresAt: null })).toEqual({
      expiresAt: null,
    });
  });

  it('validates claudeSubscriptionTestSchema and verify result reasons', () => {
    expect(claudeSubscriptionTestSchema.parse({ model: '  claude-opus-4-6  ' })).toEqual({
      model: 'claude-opus-4-6',
    });
    const invalidTest = claudeSubscriptionTestSchema.safeParse({ model: 'claude sonnet!' });
    expect(invalidTest.success).toBe(false);
    if (!invalidTest.success) {
      expect(invalidTest.error.issues[0]?.message).toBe('Invalid model id');
    }

    for (const reason of ['auth', 'timeout', 'unavailable', 'quota', 'failed']) {
      expect(claudeSubscriptionVerifyResultSchema.parse({ ok: false, reason })).toEqual({
        ok: false,
        reason,
      });
    }
    expect(
      claudeSubscriptionVerifyResultSchema.safeParse({ ok: false, reason: 'missing_local_login' })
        .success,
    ).toBe(false);
  });
});
