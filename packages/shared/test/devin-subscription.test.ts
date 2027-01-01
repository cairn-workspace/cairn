import { describe, expect, it } from 'vitest';
import {
  createDevinSubscriptionSchema,
  devinSubscriptionModelSchema,
  devinSubscriptionSchema,
  devinSubscriptionVerifyResultSchema,
  renameDevinSubscriptionSchema,
} from '../src/models/devin-subscription.js';

const VALID_TOKEN = 'x'.repeat(16);

describe('devin-subscription', () => {
  it('validates devinSubscriptionModelSchema bounds and optional metadata', () => {
    expect(
      devinSubscriptionModelSchema.parse({
        id: 'devin-swe-1',
        name: 'Devin SWE 1',
        family: 'devin',
        costTier: 'standard',
        costSummary: 'included',
        contextTokens: 200_000,
        supportsImages: true,
        isNew: true,
        isBeta: false,
      }),
    ).toMatchObject({ id: 'devin-swe-1', contextTokens: 200_000, supportsImages: true });

    for (const invalid of [
      { id: '', name: 'Devin' },
      { id: 'x'.repeat(257), name: 'Devin' },
      { id: 'devin-1', name: '' },
      { id: 'devin-1', name: 'x'.repeat(257) },
      { id: 'devin-1', name: 'Devin', family: 'f'.repeat(257) },
      { id: 'devin-1', name: 'Devin', costSummary: 'c'.repeat(513) },
      { id: 'devin-1', name: 'Devin', contextTokens: 0 },
      { id: 'devin-1', name: 'Devin', contextTokens: 12.5 },
    ]) {
      expect(devinSubscriptionModelSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('validates devinSubscriptionSchema records and kind literal', () => {
    expect(
      devinSubscriptionSchema.parse({
        id: 'sub-devin-1',
        kind: 'devin-subscription',
        label: 'Team Devin',
        accountName: null,
        expiresAt: null,
        enabled: true,
        enabledAt: 1_700_000_000_000,
        models: [{ id: 'devin-1', name: 'Devin 1' }],
        createdAt: 1_700_000_000_000,
      }),
    ).toMatchObject({ id: 'sub-devin-1', kind: 'devin-subscription' });

    expect(
      devinSubscriptionSchema.safeParse({
        id: 'sub-devin-1',
        kind: 'claude-subscription',
        label: 'Wrong Kind',
        expiresAt: null,
        createdAt: 1_700_000_000_000,
      }).success,
    ).toBe(false);
  });

  it('validates createDevinSubscriptionSchema token format, length bounds, trimming, and errors', () => {
    expect(VALID_TOKEN.length).toBe(16);
    expect(
      createDevinSubscriptionSchema.parse({
        label: '  Devin Pro  ',
        token: `  ${VALID_TOKEN}  `,
        expiresAt: 1_800_000_000_000,
      }),
    ).toEqual({
      label: 'Devin Pro',
      token: VALID_TOKEN,
      expiresAt: 1_800_000_000_000,
    });

    const maxToken = 'a'.repeat(4096);
    expect(
      createDevinSubscriptionSchema.parse({
        label: 'Max Token',
        token: maxToken,
        expiresAt: null,
      }).token.length,
    ).toBe(4096);

    for (const badToken of [
      'a'.repeat(15),
      'a'.repeat(4097),
      'devin_tok_12345!',
      'devin tok 123456',
    ]) {
      const parsed = createDevinSubscriptionSchema.safeParse({
        label: 'Devin',
        token: badToken,
      });
      expect(parsed.success).toBe(false);
      if (!parsed.success) {
        expect(parsed.error.issues[0]?.message).toBe('Invalid credential format');
      }
    }

    expect(
      createDevinSubscriptionSchema.safeParse({ label: '   ', token: VALID_TOKEN }).success,
    ).toBe(false);
    expect(
      createDevinSubscriptionSchema.safeParse({ label: 'a'.repeat(101), token: VALID_TOKEN })
        .success,
    ).toBe(false);
    expect(
      createDevinSubscriptionSchema.safeParse({
        label: 'Devin',
        token: VALID_TOKEN,
        expiresAt: 0,
      }).success,
    ).toBe(false);
  });

  it('requires at least one field in renameDevinSubscriptionSchema and validates verify results', () => {
    const emptyPatch = renameDevinSubscriptionSchema.safeParse({});
    expect(emptyPatch.success).toBe(false);
    if (!emptyPatch.success) {
      expect(emptyPatch.error.issues[0]?.message).toBe('Nothing to update');
    }

    expect(renameDevinSubscriptionSchema.parse({ label: ' Renamed ' })).toEqual({
      label: 'Renamed',
    });
    expect(renameDevinSubscriptionSchema.parse({ models: [] })).toEqual({ models: [] });
    expect(renameDevinSubscriptionSchema.parse({ token: VALID_TOKEN })).toEqual({
      token: VALID_TOKEN,
    });
    expect(renameDevinSubscriptionSchema.parse({ expiresAt: null })).toEqual({
      expiresAt: null,
    });

    for (const reason of ['auth', 'timeout', 'unavailable', 'failed']) {
      expect(devinSubscriptionVerifyResultSchema.parse({ ok: false, reason })).toEqual({
        ok: false,
        reason,
      });
    }
    expect(
      devinSubscriptionVerifyResultSchema.safeParse({ ok: false, reason: 'quota' }).success,
    ).toBe(false);
  });
});
