import { randomBytes } from 'node:crypto';
import { DESIGN_PAGE_SANDBOX } from '../tasks/artifact-versions.js';

export const DEFAULT_PREVIEW_TOKEN_TTL_MS = 5 * 60_000;
export const MAX_PREVIEW_TOKEN_TTL_MS = 15 * 60_000;
export const MIN_PREVIEW_TOKEN_TTL_MS = 1_000;
export const MAX_PREVIEW_TOKENS = 2_048;

export interface PreviewTokenPayload {
  readonly teamId: string;
  readonly projectId: string;
  readonly versionId?: string;
  readonly ref?: string;
}

export interface PreviewTokenRecord extends PreviewTokenPayload {
  readonly expiresAt: number;
}

export interface PreviewTokenBook {
  issue(
    payload: PreviewTokenPayload,
    opts?: { ttlMs?: number; now?: number },
  ): { readonly token: string; readonly expiresAt: number };
  verify(token: string, now?: number): PreviewTokenRecord | null;
}

export function createPreviewTokenBook(
  defaultTtlMs: number = DEFAULT_PREVIEW_TOKEN_TTL_MS,
  maxEntries: number = MAX_PREVIEW_TOKENS,
): PreviewTokenBook {
  const entries = new Map<string, PreviewTokenRecord>();
  const safeDefaultTtl = Number.isFinite(defaultTtlMs)
    ? defaultTtlMs
    : DEFAULT_PREVIEW_TOKEN_TTL_MS;
  const capacity =
    Number.isFinite(maxEntries) && maxEntries >= 1 ? Math.trunc(maxEntries) : MAX_PREVIEW_TOKENS;
  return {
    issue(payload, opts) {
      const now = opts?.now !== undefined && Number.isFinite(opts.now) ? opts.now : Date.now();
      for (const [key, rec] of entries) {
        if (rec.expiresAt <= now) entries.delete(key);
      }
      const rawTtl = opts?.ttlMs;
      const requestedTtl =
        rawTtl !== undefined && Number.isFinite(rawTtl) ? rawTtl : safeDefaultTtl;
      const clampedTtl = Math.min(
        Math.max(Math.trunc(requestedTtl), MIN_PREVIEW_TOKEN_TTL_MS),
        MAX_PREVIEW_TOKEN_TTL_MS,
      );
      while (entries.size >= capacity) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) break;
        entries.delete(oldest);
      }
      const token = randomBytes(24).toString('base64url');
      const expiresAt = now + clampedTtl;
      entries.set(token, { ...payload, expiresAt });
      return { token, expiresAt };
    },
    verify(token, now = Date.now()) {
      if (!token) return null;
      const checkNow = Number.isFinite(now) ? now : Date.now();
      const rec = entries.get(token);
      if (rec === undefined) return null;
      if (rec.expiresAt <= checkNow) {
        entries.delete(token);
        return null;
      }
      return rec;
    },
  };
}

export const PREVIEW_CSP = `${DESIGN_PAGE_SANDBOX}; frame-ancestors 'none'`;

export function previewHtmlResponse(html: Buffer): Response {
  return new Response(new Uint8Array(html), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(html.length),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'cross-origin',
      'content-security-policy': PREVIEW_CSP,
    },
  });
}
