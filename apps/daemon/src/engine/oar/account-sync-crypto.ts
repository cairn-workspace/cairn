import {
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
  randomBytes,
} from 'node:crypto';
import type { AccountSyncSealed, AccountVendor } from '@cairn/shared';
import { AES_256_GCM_ALGORITHM, AES_256_GCM_IV_BYTES, AES_256_GCM_TAG_BYTES } from '@cairn/shared';

export interface AccountSyncContext {
  readonly transferId: string;
  readonly vendor: AccountVendor;
  readonly targetMachineId: string;
}

export interface AccountSyncKeyPair {
  readonly publicKey: string;
  readonly privateKey: KeyObject;
}

const INFO_PREFIX = 'cairn-account-sync/v1';

function rawPublicKey(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' });
  if (typeof jwk.x !== 'string') throw new Error('x25519 key without x');
  return Buffer.from(jwk.x, 'base64url');
}

function importPublicKey(encoded: string): KeyObject {
  return createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x: encoded }, format: 'jwk' });
}

function boundContext(context: AccountSyncContext): Buffer {
  return Buffer.from(
    JSON.stringify([INFO_PREFIX, context.transferId, context.vendor, context.targetMachineId]),
  );
}

function sessionKey(
  privateKey: KeyObject,
  peer: KeyObject,
  senderKey: Buffer,
  targetKey: Buffer,
  context: AccountSyncContext,
): Buffer {
  const shared = diffieHellman({ privateKey, publicKey: peer });
  if (shared.every((byte) => byte === 0)) throw new Error('x25519 produced a zero secret');
  const salt = Buffer.concat([senderKey, targetKey]);
  return Buffer.from(hkdfSync('sha256', shared, salt, boundContext(context), 32));
}

export function createAccountSyncKeyPair(): AccountSyncKeyPair {
  const pair = generateKeyPairSync('x25519');
  return {
    publicKey: rawPublicKey(pair.publicKey).toString('base64url'),
    privateKey: pair.privateKey,
  };
}

export function sealAccountSync(
  plaintext: Buffer,
  targetPublicKey: string,
  context: AccountSyncContext,
): AccountSyncSealed {
  const target = importPublicKey(targetPublicKey);
  const ephemeral = generateKeyPairSync('x25519');
  const senderKey = rawPublicKey(ephemeral.publicKey);
  const key = sessionKey(ephemeral.privateKey, target, senderKey, rawPublicKey(target), context);
  const nonce = randomBytes(AES_256_GCM_IV_BYTES);
  const cipher = createCipheriv(AES_256_GCM_ALGORITHM, key, nonce);
  cipher.setAAD(boundContext(context));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  key.fill(0);
  return {
    v: 1,
    epk: senderKey.toString('base64url'),
    nonce: nonce.toString('base64url'),
    ct: ciphertext.toString('base64url'),
  };
}

export function openAccountSync(
  sealed: AccountSyncSealed,
  keyPair: AccountSyncKeyPair,
  context: AccountSyncContext,
): Buffer {
  const senderKey = Buffer.from(sealed.epk, 'base64url');
  const key = sessionKey(
    keyPair.privateKey,
    importPublicKey(sealed.epk),
    senderKey,
    Buffer.from(keyPair.publicKey, 'base64url'),
    context,
  );
  const body = Buffer.from(sealed.ct, 'base64url');
  if (body.length < AES_256_GCM_TAG_BYTES) throw new Error('sealed account sync is too short');
  const decipher = createDecipheriv(
    AES_256_GCM_ALGORITHM,
    key,
    Buffer.from(sealed.nonce, 'base64url'),
  );
  decipher.setAAD(boundContext(context));
  decipher.setAuthTag(body.subarray(body.length - AES_256_GCM_TAG_BYTES));
  try {
    return Buffer.concat([
      decipher.update(body.subarray(0, body.length - AES_256_GCM_TAG_BYTES)),
      decipher.final(),
    ]);
  } finally {
    key.fill(0);
  }
}
