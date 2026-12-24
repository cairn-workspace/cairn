import { describe, expect, test } from 'vitest';
import {
  createAccountSyncKeyPair,
  openAccountSync,
  sealAccountSync,
} from '../src/runtime/oar/account-sync-crypto.js';

const CONTEXT = {
  transferId: 'transfer_0123456789abcdef',
  vendor: 'devin',
  targetMachineId: 'm-target',
} as const;

function flip(encoded: string, at: number): string {
  const bytes = Buffer.from(encoded, 'base64url');
  bytes[at] = (bytes[at] ?? 0) ^ 0x01;
  return bytes.toString('base64url');
}

describe('account sync sealing', () => {
  test('opens only with the target key for the same transfer, vendor and runner', () => {
    for (let round = 0; round < 8; round += 1) {
      const target = createAccountSyncKeyPair();
      const plaintext = `secret-${round}`;
      const sealed = sealAccountSync(Buffer.from(plaintext), target.publicKey, CONTEXT);

      expect(openAccountSync(sealed, target, CONTEXT).toString()).toBe(plaintext);
      expect(sealed.ct).not.toContain(Buffer.from(plaintext).toString('base64url'));
      expect(() => openAccountSync(sealed, createAccountSyncKeyPair(), CONTEXT)).toThrow();
      for (const other of [
        { ...CONTEXT, transferId: 'transfer_fedcba9876543210' },
        { ...CONTEXT, vendor: 'opencode' as const },
        { ...CONTEXT, targetMachineId: 'm-other' },
      ]) {
        expect(() => openAccountSync(sealed, target, other)).toThrow();
      }
    }
  });

  test('a changed byte in the ciphertext, its tag or the nonce is refused', () => {
    const target = createAccountSyncKeyPair();
    const sealed = sealAccountSync(Buffer.from('secret'), target.publicKey, CONTEXT);
    const length = Buffer.from(sealed.ct, 'base64url').length;

    for (const at of [0, length - 17, length - 1]) {
      expect(() =>
        openAccountSync({ ...sealed, ct: flip(sealed.ct, at) }, target, CONTEXT),
      ).toThrow();
    }
    expect(() =>
      openAccountSync({ ...sealed, nonce: flip(sealed.nonce, 0) }, target, CONTEXT),
    ).toThrow();
    expect(() => openAccountSync({ ...sealed, ct: '' }, target, CONTEXT)).toThrow();
  });
});
