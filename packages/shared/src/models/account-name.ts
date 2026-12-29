import { stripAnsiEscapes } from '../tools/ansi.js';
import { redactSecrets } from '../tools/secret-redaction.js';

export const ACCOUNT_NAME_MAX_LENGTH = 200;

const CREDENTIAL_PREFIX_PATTERN =
  /^(?:sk-|AIza|ghp_|gho_|ghu_|ghs_|ghr_|cog_|eyJ|ya29\.|1\/\/|v1:|cairn-sb1:|Bearer\s)/i;

function replaceControlCharsWithSpaces(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.charCodeAt(0);
    out += code < 0x20 || code === 0x7f ? ' ' : ch;
  }
  return out;
}

function decodeBase64UrlUtf8(input: string): string | null {
  const normalized = input.replace(/-/g, '+').replace(/_/g, '/');
  const pad = normalized.length % 4;
  const padded = pad === 0 ? normalized : normalized + '='.repeat(4 - pad);
  try {
    const binary = globalThis.atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function sanitizeAccountName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = replaceControlCharsWithSpaces(stripAnsiEscapes(raw)).replace(/\s+/g, ' ').trim();
  if (
    cleaned === '' ||
    CREDENTIAL_PREFIX_PATTERN.test(cleaned) ||
    redactSecrets(cleaned).count > 0
  ) {
    return null;
  }
  return cleaned.slice(0, ACCOUNT_NAME_MAX_LENGTH);
}

export function extractJwtAccountName(token: string | null | undefined): string | null {
  if (typeof token !== 'string') return null;
  const parts = token.trim().split('.');
  const payload = parts[1];
  if (parts.length !== 3 || payload === undefined || payload === '') return null;
  const jsonText = decodeBase64UrlUtf8(payload);
  if (jsonText === null) return null;
  try {
    const decoded = JSON.parse(jsonText) as unknown;
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return null;
    const claims = decoded as Record<string, unknown>;
    const openAiProfile = claims['https://api.openai.com/profile'];
    const profileEmail =
      typeof openAiProfile === 'object' && openAiProfile !== null && !Array.isArray(openAiProfile)
        ? (openAiProfile as { email?: unknown }).email
        : undefined;
    for (const candidate of [claims.email, profileEmail, claims.preferred_username, claims.name]) {
      const clean = sanitizeAccountName(candidate);
      if (clean !== null) return clean;
    }
    return null;
  } catch {
    return null;
  }
}

export function distinctAccountName(
  label: string,
  accountName: string | null | undefined,
): string | null {
  const clean = sanitizeAccountName(accountName);
  if (clean === null) return null;
  if (label.toLowerCase().includes(clean.toLowerCase())) return null;
  return clean;
}

export function subscriptionDisplayName(
  label: string,
  accountName: string | null | undefined,
): string {
  const distinct = distinctAccountName(label, accountName);
  return distinct === null ? label : `${label} (${distinct})`;
}
