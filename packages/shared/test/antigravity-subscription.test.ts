import { describe, expect, it } from 'vitest';
import {
  ANTIGRAVITY_MODEL_NAME_MAX_LENGTH,
  ANTIGRAVITY_TOKEN_REGEX,
  antigravitySubscriptionModelSchema,
  antigravitySubscriptionSchema,
  antigravitySubscriptionVerifyResultSchema,
  createAntigravitySubscriptionSchema,
  isInternalAntigravityModelId,
  renameAntigravitySubscriptionSchema,
} from '../src/models/antigravity-subscription.js';

describe('antigravity-subscription', () => {
  it('validates ANTIGRAVITY_TOKEN_REGEX length bounds and character set', () => {
    expect(ANTIGRAVITY_MODEL_NAME_MAX_LENGTH).toBe(256);
    expect(ANTIGRAVITY_TOKEN_REGEX.test('a'.repeat(16))).toBe(true);
    expect(ANTIGRAVITY_TOKEN_REGEX.test('a'.repeat(4096))).toBe(true);
    expect(ANTIGRAVITY_TOKEN_REGEX.test('Ab09._~$+/=-abcd')).toBe(true);

    expect(ANTIGRAVITY_TOKEN_REGEX.test('a'.repeat(15))).toBe(false);
    expect(ANTIGRAVITY_TOKEN_REGEX.test('a'.repeat(4097))).toBe(false);
    expect(ANTIGRAVITY_TOKEN_REGEX.test('valid_prefix_1234!')).toBe(false);
    expect(ANTIGRAVITY_TOKEN_REGEX.test('valid prefix 12345')).toBe(false);
  });

  it('classifies internal vs public Antigravity model ids', () => {
    for (const internal of [
      '',
      '   ',
      'chat_0',
      'CHAT_42',
      '  tab_autocomplete  ',
      'TAB_next',
      'gemini-image',
      'GEMINI-IMAGE',
      'claude-tiered',
      'CLAUDE-TIERED',
      'models/gemini-2.5-pro',
      'MODELS/flash',
    ]) {
      expect(isInternalAntigravityModelId(internal)).toBe(true);
    }

    for (const external of [
      'gemini-2.5-pro',
      'claude-sonnet-4-6',
      'chat_preview',
      'my_tab_model',
      'gemini-image-v2',
      'claude-tiered-v2',
      'custom/models/pro',
    ]) {
      expect(isInternalAntigravityModelId(external)).toBe(false);
    }
  });

  it('enforces strict model schema and full subscription record shape', () => {
    expect(
      antigravitySubscriptionModelSchema.parse({ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }),
    ).toEqual({ id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' });

    expect(
      antigravitySubscriptionModelSchema.safeParse({
        id: 'gemini-2.5-pro',
        name: 'Gemini 2.5 Pro',
        extra: true,
      }).success,
    ).toBe(false);
    expect(antigravitySubscriptionModelSchema.safeParse({ id: '', name: 'Gemini' }).success).toBe(
      false,
    );
    expect(
      antigravitySubscriptionModelSchema.safeParse({
        id: 'gemini',
        name: 'x'.repeat(257),
      }).success,
    ).toBe(false);

    expect(
      antigravitySubscriptionSchema.parse({
        id: 'sub-1',
        kind: 'antigravity-subscription',
        label: 'Personal',
        hasToken: true,
        expiresAt: null,
        createdAt: 1_700_000_000_000,
      }),
    ).toMatchObject({ id: 'sub-1', kind: 'antigravity-subscription', hasToken: true });

    expect(
      antigravitySubscriptionSchema.safeParse({
        id: 'sub-1',
        kind: 'claude-subscription',
        label: 'Personal',
        hasToken: true,
        expiresAt: null,
        createdAt: 1_700_000_000_000,
      }).success,
    ).toBe(false);
  });

  it('validates createAntigravitySubscriptionSchema trimming, nullability, and error messages', () => {
    const token = 'AgTok_0123456789+/=';
    expect(
      createAntigravitySubscriptionSchema.parse({
        label: '  Main Account  ',
        token: `  ${token}  `,
        expiresAt: 1_800_000_000_000,
        runnerId: 'runner-1',
      }),
    ).toEqual({
      label: 'Main Account',
      token,
      expiresAt: 1_800_000_000_000,
      runnerId: 'runner-1',
    });

    expect(
      createAntigravitySubscriptionSchema.parse({
        label: 'Local OAuth',
        token: null,
        expiresAt: null,
      }),
    ).toEqual({ label: 'Local OAuth', token: null, expiresAt: null });

    const badToken = createAntigravitySubscriptionSchema.safeParse({
      label: 'Main',
      token: 'short',
    });
    expect(badToken.success).toBe(false);
    if (!badToken.success) {
      expect(badToken.error.issues[0]?.message).toBe('Invalid credential format');
    }

    expect(createAntigravitySubscriptionSchema.safeParse({ label: '   ' }).success).toBe(false);
    expect(createAntigravitySubscriptionSchema.safeParse({ label: 'a'.repeat(101) }).success).toBe(
      false,
    );
    expect(
      createAntigravitySubscriptionSchema.safeParse({ label: 'Main', expiresAt: 0 }).success,
    ).toBe(false);
    expect(
      createAntigravitySubscriptionSchema.safeParse({ label: 'Main', expiresAt: 12.5 }).success,
    ).toBe(false);
    expect(
      createAntigravitySubscriptionSchema.safeParse({ label: 'Main', runnerId: '' }).success,
    ).toBe(false);
  });

  it('requires at least one field in renameAntigravitySubscriptionSchema and validates verify results', () => {
    const emptyPatch = renameAntigravitySubscriptionSchema.safeParse({});
    expect(emptyPatch.success).toBe(false);
    if (!emptyPatch.success) {
      expect(emptyPatch.error.issues[0]?.message).toBe('Nothing to update');
    }

    expect(renameAntigravitySubscriptionSchema.parse({ label: ' Renamed ' })).toEqual({
      label: 'Renamed',
    });
    expect(renameAntigravitySubscriptionSchema.parse({ models: [] })).toEqual({ models: [] });
    expect(renameAntigravitySubscriptionSchema.parse({ runnerId: 'r1' })).toEqual({
      runnerId: 'r1',
    });
    const sampleToken = 'a'.repeat(16);
    expect(renameAntigravitySubscriptionSchema.parse({ token: sampleToken })).toEqual({
      token: sampleToken,
    });
    expect(renameAntigravitySubscriptionSchema.parse({ expiresAt: null })).toEqual({
      expiresAt: null,
    });
    expect(renameAntigravitySubscriptionSchema.safeParse({ token: null }).success).toBe(false);

    for (const reason of ['auth', 'timeout', 'unavailable', 'failed', 'missing_local_login']) {
      expect(
        antigravitySubscriptionVerifyResultSchema.parse({ ok: false, reason, runnerName: null }),
      ).toEqual({ ok: false, reason, runnerName: null });
    }
    expect(
      antigravitySubscriptionVerifyResultSchema.safeParse({ ok: false, reason: 'unknown' }).success,
    ).toBe(false);
  });
});
