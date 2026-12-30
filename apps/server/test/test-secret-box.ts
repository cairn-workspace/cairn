import { randomBytes } from 'node:crypto';
import { AES_256_GCM_KEY_BYTES } from '@cairn/shared';
import { createAesGcmEnvelopeCodec, type KeySecretBox } from '../src/lib/secret-box.js';

export function createEphemeralSecretBox(): KeySecretBox {
  return createAesGcmEnvelopeCodec(randomBytes(AES_256_GCM_KEY_BYTES));
}
