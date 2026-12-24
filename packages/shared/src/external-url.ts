import { z } from 'zod';
import type { AccountVendor } from './records/runner-accounts.js';

export const EXTERNAL_URL_MAX_CHARS = 4096;

export function parseHttpsUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > EXTERNAL_URL_MAX_CHARS) {
    return null;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null;
    return url;
  } catch {
    return null;
  }
}

export const httpsUrlSchema = z
  .string()
  .max(EXTERNAL_URL_MAX_CHARS)
  .refine((value) => parseHttpsUrl(value) !== null, { message: 'must be an https URL' });

const VENDOR_LOGIN_DOMAINS: Partial<Record<AccountVendor, readonly string[]>> = {
  claude: ['claude.ai', 'claude.com'],
  codex: ['openai.com', 'chatgpt.com'],
  xai: ['x.ai'],
  grok: ['x.ai', 'grok.com'],
  antigravity: ['google.com', 'antigravity.google'],
  copilot: ['github.com'],
};

function hostIsWithin(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function isVendorLoginUrl(vendor: AccountVendor, value: unknown): boolean {
  const url = parseHttpsUrl(value);
  if (url === null) return false;
  const domains = VENDOR_LOGIN_DOMAINS[vendor];
  return domains === undefined || domains.some((domain) => hostIsWithin(url.hostname, domain));
}

export function vendorLoginUrlSchema(vendor: AccountVendor) {
  return z
    .string()
    .max(EXTERNAL_URL_MAX_CHARS)
    .refine((value) => isVendorLoginUrl(vendor, value), {
      message: `must be an https ${vendor} sign-in URL`,
    });
}

export function addVendorLoginUrlIssue(
  event: { vendor: AccountVendor; url?: string | undefined },
  ctx: z.RefinementCtx,
): void {
  if (event.url !== undefined && !isVendorLoginUrl(event.vendor, event.url)) {
    ctx.addIssue({
      code: 'custom',
      path: ['url'],
      message: `must be an https ${event.vendor} sign-in URL`,
    });
  }
}
