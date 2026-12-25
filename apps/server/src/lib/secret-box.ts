import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  AES_256_GCM_ALGORITHM,
  AES_256_GCM_IV_BYTES,
  AES_256_GCM_KEY_BYTES,
  AES_256_GCM_TAG_BYTES,
  SECRET_BOX_ENVELOPE_VERSION,
  type SecretBox,
} from '@cairn/shared';

export class SecretBoxError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'SecretBoxError';
  }
}

export type KeySecretBox = SecretBox & { keyBytes: Buffer };

export function createAesGcmEnvelopeCodec(key: Buffer): KeySecretBox {
  if (key.length !== AES_256_GCM_KEY_BYTES) {
    throw new SecretBoxError(`invalid key length (expected ${AES_256_GCM_KEY_BYTES} bytes)`);
  }
  return {
    keyBytes: key,
    seal(plaintext: string): string {
      const iv = randomBytes(AES_256_GCM_IV_BYTES);
      const cipher = createCipheriv(AES_256_GCM_ALGORITHM, key, iv);
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const body = Buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
      return `${SECRET_BOX_ENVELOPE_VERSION}:${body.toString('base64')}`;
    },
    open(envelope: string): string {
      const sep = envelope.indexOf(':');
      const version = sep >= 0 ? envelope.slice(0, sep) : '';
      if (version !== SECRET_BOX_ENVELOPE_VERSION) {
        throw new SecretBoxError(`unknown envelope version: ${version || '(missing)'}`);
      }
      const body = Buffer.from(envelope.slice(sep + 1), 'base64');
      if (body.length < AES_256_GCM_IV_BYTES + AES_256_GCM_TAG_BYTES) {
        throw new SecretBoxError('malformed envelope: truncated body');
      }
      const iv = body.subarray(0, AES_256_GCM_IV_BYTES);
      const authTag = body.subarray(body.length - AES_256_GCM_TAG_BYTES);
      const ciphertext = body.subarray(AES_256_GCM_IV_BYTES, body.length - AES_256_GCM_TAG_BYTES);
      try {
        const decipher = createDecipheriv(AES_256_GCM_ALGORITHM, key, iv);
        decipher.setAuthTag(authTag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      } catch (err) {
        throw new SecretBoxError('envelope authentication failed (tampered or wrong keyfile)', {
          cause: err,
        });
      }
    },
  };
}

export function createKeyfileSecretBox(keyfilePath: string): KeySecretBox {
  mkdirSync(dirname(keyfilePath), { recursive: true });
  if (!existsSync(keyfilePath)) {
    writeFileSync(keyfilePath, `${randomBytes(AES_256_GCM_KEY_BYTES).toString('base64')}\n`, {
      mode: 0o600,
    });
    chmodSync(keyfilePath, 0o600); // writeFileSync's mode is trimmed by umask
  }
  const key = Buffer.from(readFileSync(keyfilePath, 'utf8').trim(), 'base64');
  if (key.length !== AES_256_GCM_KEY_BYTES) {
    throw new SecretBoxError(
      `keyfile malformed (expected base64 of ${AES_256_GCM_KEY_BYTES} bytes): ${keyfilePath}`,
    );
  }
  return createAesGcmEnvelopeCodec(key);
}

export function createEphemeralSecretBox(): KeySecretBox {
  return createAesGcmEnvelopeCodec(randomBytes(AES_256_GCM_KEY_BYTES));
}
