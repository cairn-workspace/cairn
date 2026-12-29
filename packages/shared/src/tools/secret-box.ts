export const AES_256_GCM_ALGORITHM = 'aes-256-gcm' as const;
export const AES_256_GCM_KEY_BYTES = 32;
export const AES_256_GCM_IV_BYTES = 12;
export const AES_256_GCM_TAG_BYTES = 16;
export const SECRET_BOX_ENVELOPE_VERSION = 'v1';

export interface SecretBox {
  seal(plaintext: string): string;
  open(envelope: string): string;
}
