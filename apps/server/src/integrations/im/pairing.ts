import { randomInt } from 'node:crypto';
import type { ImPairedSender } from '@cairn/shared';

/** Non-ambiguous 32-char alphabet (excludes 0/O, 1/I/l). */
export const PAIRING_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_CODE_TTL_MS = 60 * 60 * 1000;
export const PAIRING_MAX_PENDING = 3;

const PAIRING_CODE_RE = new RegExp(`^[${PAIRING_CODE_ALPHABET}]{${PAIRING_CODE_LENGTH}}$`);

export function generatePairingCode(): string {
  let code = '';
  for (let i = 0; i < PAIRING_CODE_LENGTH; i++) {
    code += PAIRING_CODE_ALPHABET[randomInt(0, PAIRING_CODE_ALPHABET.length)];
  }
  return code;
}

export function isValidPairingCode(code: string): boolean {
  return PAIRING_CODE_RE.test(code.trim().toUpperCase());
}

export function isPairingExpired(requestedAt: number, now: number): boolean {
  return now - requestedAt >= PAIRING_CODE_TTL_MS;
}

export function parseOwnerAllowlist(raw: string | undefined): Set<string> {
  const set = new Set<string>();
  if (raw === undefined || raw.trim() === '') return set;
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (trimmed !== '') set.add(trimmed);
  }
  return set;
}

export function isAllowlistedSender(senderId: string, allowlist: ReadonlySet<string>): boolean {
  return allowlist.size > 0 && allowlist.has(senderId);
}

/**
 * Separates DM chat access from owner-only actions (`stop`/`cancel`, `/to #N`, card answers).
 * - When an explicit owner allowlist is configured, only allowlisted owner IDs have owner access.
 * - Otherwise, paired senders default to owner unless explicitly marked `access: 'dm'`.
 */
export function hasOwnerAccess(
  sender: ImPairedSender | undefined,
  senderId: string,
  ownerAllowlist: ReadonlySet<string>,
): boolean {
  if (ownerAllowlist.size > 0) {
    return ownerAllowlist.has(senderId);
  }
  if (sender === undefined) return false;
  return sender.access !== 'dm';
}
