import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_SYNC_MIN_RUNNER_PROTOCOL,
  ACCOUNT_SYNC_PLAINTEXT_MAX_BYTES,
  accountSyncAccountIdSchema,
  accountSyncPublicKeySchema,
  accountSyncRunnerFailureSchema,
  accountSyncSealedSchema,
  accountSyncTransferIdSchema,
} from '../src/protocol/account-sync-wire.js';

describe('account-sync-wire', () => {
  it('enforces protocol floor, account/transfer ID regexes, and 43-char base64url public key format', () => {
    expect(ACCOUNT_SYNC_MIN_RUNNER_PROTOCOL).toBe(7);
    expect(ACCOUNT_SYNC_PLAINTEXT_MAX_BYTES).toBe(256 * 1024);

    expect(accountSyncAccountIdSchema.parse('acct_1-A')).toBe('acct_1-A');
    expect(accountSyncAccountIdSchema.safeParse('').success).toBe(false);
    expect(accountSyncAccountIdSchema.safeParse('a'.repeat(65)).success).toBe(false);
    expect(accountSyncAccountIdSchema.safeParse('bad/id').success).toBe(false);

    expect(accountSyncTransferIdSchema.parse('t'.repeat(16))).toBe('t'.repeat(16));
    expect(accountSyncTransferIdSchema.safeParse('t'.repeat(15)).success).toBe(false);
    expect(accountSyncTransferIdSchema.safeParse('t'.repeat(65)).success).toBe(false);

    expect(accountSyncPublicKeySchema.parse('k'.repeat(43))).toBe('k'.repeat(43));
    expect(accountSyncPublicKeySchema.safeParse('k'.repeat(42)).success).toBe(false);
    expect(accountSyncPublicKeySchema.safeParse('k'.repeat(44)).success).toBe(false);
    expect(accountSyncPublicKeySchema.safeParse(`${'k'.repeat(42)}=`).success).toBe(false);
  });

  it('validates accountSyncSealedSchema version, nonce, ciphertext bounds, and runner failure codes', () => {
    const valid = {
      v: 1 as const,
      epk: 'E'.repeat(43),
      nonce: 'N'.repeat(16),
      ct: 'C'.repeat(22),
    };
    expect(accountSyncSealedSchema.parse(valid)).toEqual(valid);

    for (const invalid of [
      { ...valid, v: 2 },
      { ...valid, epk: 'E'.repeat(42) },
      { ...valid, nonce: 'N'.repeat(15) },
      { ...valid, nonce: 'N'.repeat(17) },
      { ...valid, ct: 'C'.repeat(21) },
      { ...valid, ct: `${'C'.repeat(21)}+` },
    ]) {
      expect(accountSyncSealedSchema.safeParse(invalid).success).toBe(false);
    }

    for (const failure of ['runner-outdated', 'source-signed-out', 'check-failed']) {
      expect(accountSyncRunnerFailureSchema.parse(failure)).toBe(failure);
    }
    expect(accountSyncRunnerFailureSchema.safeParse('unknown-failure').success).toBe(false);
  });
});
