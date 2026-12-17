import { createHash } from 'node:crypto';
import type { MiddlewareHandler } from 'hono';
import { etag } from 'hono/etag';

const VARY_VALUES = ['Accept-Encoding', 'Cookie', 'Authorization'];

export interface ConditionalGetOptions {
  readonly volatileJsonKeys?: readonly string[];
  readonly countdownJsonKeys?: readonly string[];
}

function mergeVary(headers: Headers): void {
  const current = headers.get('vary');
  if (current === null) {
    headers.set('vary', VARY_VALUES.join(', '));
    return;
  }
  if (current.trim() === '*') return;
  const present = new Set(current.split(',').map((value) => value.trim().toLowerCase()));
  const missing = VARY_VALUES.filter((value) => !present.has(value.toLowerCase()));
  if (missing.length > 0) headers.set('vary', `${current}, ${missing.join(', ')}`);
}

function canonicalizeJsonForEtag(
  text: string,
  volatileKeys: ReadonlySet<string>,
  countdownKeys: ReadonlySet<string>,
  watchedTokens: readonly string[],
): string | null {
  if (text === '') return null;
  if (!watchedTokens.some((token) => text.includes(token))) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const canonical: string | undefined = JSON.stringify(parsed, (key, value: unknown) => {
    if (key !== '' && volatileKeys.has(key)) return undefined;
    if (key !== '' && countdownKeys.has(key) && typeof value === 'number') {
      return value > 0 ? 1 : 0;
    }
    return value;
  });
  return typeof canonical === 'string' ? canonical : null;
}

async function computeStableJsonEtag(
  res: Response,
  volatileKeys: ReadonlySet<string>,
  countdownKeys: ReadonlySet<string>,
  watchedTokens: readonly string[],
): Promise<string | null> {
  const text = await res.clone().text();
  const canonical = canonicalizeJsonForEtag(text, volatileKeys, countdownKeys, watchedTokens);
  if (typeof canonical !== 'string') return null;
  const digest = createHash('sha1').update(canonical, 'utf8').digest('hex');
  return `W/"${digest}"`;
}

export function conditionalGet(options?: ConditionalGetOptions): MiddlewareHandler {
  const tag = etag({ weak: true });
  const volatileKeys = new Set(options?.volatileJsonKeys ?? []);
  const countdownKeys = new Set(options?.countdownJsonKeys ?? []);
  if (volatileKeys.size === 0 && countdownKeys.size === 0) {
    return async (c, next) => {
      await tag(c, next);
      if (c.res.status === 200 || c.res.status === 304) {
        c.res.headers.set('cache-control', 'private, no-cache');
        mergeVary(c.res.headers);
      }
    };
  }
  const watchedTokens = [...volatileKeys, ...countdownKeys].map((key) => JSON.stringify(key));
  return async (c, next) => {
    await tag(c, async () => {
      await next();
      if (
        (c.req.method === 'GET' || c.req.method === 'HEAD' || c.req.method === 'QUERY') &&
        c.res.ok &&
        !c.res.headers.has('etag') &&
        !c.res.headers.has('content-encoding') &&
        (c.res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')
      ) {
        const stableTag = await computeStableJsonEtag(
          c.res,
          volatileKeys,
          countdownKeys,
          watchedTokens,
        );
        if (stableTag !== null) {
          c.res.headers.set('etag', stableTag);
        }
      }
    });
    if (c.res.status === 200 || c.res.status === 304) {
      c.res.headers.set('cache-control', 'private, no-cache');
      mergeVary(c.res.headers);
    }
  };
}
