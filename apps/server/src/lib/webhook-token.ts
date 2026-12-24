import { randomBytes } from 'node:crypto';
import { timingSafeBytesEqual } from '@cairn/shared/timing-safe';
import { sha256Hex } from './crypto.js';

export interface WebhookSecret {
  token: string;
  hash: string;
  masked: string;
}

export function webhookSecretOf(token: string): Omit<WebhookSecret, 'token'> {
  return {
    hash: sha256Hex(token),
    masked: `${token.slice(0, 12)}…${token.slice(-4)}`,
  };
}

export function newWebhookToken(): WebhookSecret {
  const token = `cairn-wh-${randomBytes(24).toString('hex')}`;
  return { token, ...webhookSecretOf(token) };
}

export function webhookTokenMatches(expectedHash: string, token: string): boolean {
  return timingSafeBytesEqual(
    Buffer.from(expectedHash, 'utf8'),
    Buffer.from(sha256Hex(token), 'utf8'),
  );
}
