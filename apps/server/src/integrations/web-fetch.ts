import dns from 'node:dns/promises';
import net from 'node:net';
import { envProxyPlan } from '@cairn/shared/env-proxy';
import { isFakeIpAddress, isPrivateAddress } from '@cairn/shared/private-address';
import { EnvHttpProxyAgent, fetch as undiciFetch } from 'undici';
import { HttpError } from '../lib/errors.js';
import { undiciResponseToWebResponse } from './connector-url-safety.js';

export const WEB_FETCH_USER_AGENT = 'Cairn-WebFetch/1.0';
const WEB_FETCH_TIMEOUT_MS = 15_000;
const WEB_FETCH_MAX_REDIRECTS = 3;
const WEB_FETCH_DEFAULT_MAX_CHARS = 12_000;
const WEB_FETCH_MIN_MAX_CHARS = 500;
const WEB_FETCH_MAX_MAX_CHARS = 24_000;
const WEB_FETCH_MAX_BYTES = 2 * 1024 * 1024;

export interface WebFetchRequest {
  readonly url: string;
  readonly maxChars?: number | undefined;
}

export interface WebFetchResult {
  readonly url: string;
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string;
  readonly title: string | null;
  readonly content: string;
  readonly truncated: boolean;
}

export interface WebFetchOptions {
  readonly fetchImpl?: typeof fetch;
  readonly dnsLookupImpl?: (hostname: string) => Promise<readonly { address: string }[]>;
  readonly env?: NodeJS.ProcessEnv;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  return isPrivateAddress(rawIp) || isFakeIpAddress(rawIp);
}

function isBlockedHostnameLiteral(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (
    lower === '' ||
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower.endsWith('.internal') ||
    lower === 'metadata.google.internal' ||
    lower === 'metadata.goog'
  ) {
    return true;
  }
  return false;
}

async function assertSafePublicUrl(
  rawUrl: string,
  dnsLookupImpl: (hostname: string) => Promise<readonly { address: string }[]>,
  allowFakeIpWhenProxied: boolean,
): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HttpError(400, `Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, `Unsupported URL protocol: ${parsed.protocol} (only http/https)`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new HttpError(400, 'URLs containing embedded credentials are not allowed');
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostnameLiteral(hostname)) {
    throw new HttpError(403, `[private_host] Blocked private or local host: ${hostname}`);
  }
  const ipFamily = net.isIP(hostname);
  if (ipFamily !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new HttpError(403, `[private_host] Blocked private or loopback IP: ${hostname}`);
    }
    return parsed;
  }
  let addresses: readonly { address: string }[];
  try {
    addresses = await dnsLookupImpl(hostname);
  } catch {
    throw new HttpError(502, `Failed to resolve host: ${hostname}`);
  }
  if (addresses.length === 0) {
    throw new HttpError(502, `Host resolved to no addresses: ${hostname}`);
  }
  for (const entry of addresses) {
    if (isFakeIpAddress(entry.address)) {
      if (allowFakeIpWhenProxied) continue;
      throw new HttpError(
        403,
        `[fake_ip_without_proxy] ${hostname} resolved to proxy Fake-IP (${entry.address}) without HTTP_PROXY/HTTPS_PROXY configured`,
      );
    }
    if (isPrivateAddress(entry.address)) {
      throw new HttpError(
        403,
        `[private_host] Blocked host resolving to private/loopback IP: ${hostname}`,
      );
    }
  }
  return parsed;
}

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const SKIP_CONTENT_TAGS: readonly string[] = ['script', 'style', 'noscript', 'svg'];
const BLOCK_BREAK_TAGS: readonly string[] = [
  'p',
  'div',
  'section',
  'article',
  'header',
  'footer',
  'main',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'tr',
  'blockquote',
  'pre',
];

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(?:([a-z]+)|#(\d+)|#x([0-9a-f]+));/gi, (match, named, dec, hex) => {
    if (typeof named === 'string') {
      const replacement = NAMED_HTML_ENTITIES[named.toLowerCase()];
      return replacement ?? match;
    }
    const code =
      typeof dec === 'string'
        ? Number.parseInt(dec, 10)
        : typeof hex === 'string'
          ? Number.parseInt(hex, 16)
          : Number.NaN;
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}

function extractTitle(html: string): string | null {
  const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  if (!match?.[1]) return null;
  const cleaned = decodeHtmlEntities(match[1].replace(/\s+/g, ' ').trim());
  return cleaned === '' ? null : cleaned;
}

function parseTagHeader(rawTag: string): { isClose: boolean; name: string; selfClosing: boolean } {
  let inner = rawTag.trim();
  const isClose = inner.startsWith('/');
  if (isClose) inner = inner.slice(1).trimStart();
  const selfClosing = inner.endsWith('/');
  if (selfClosing) inner = inner.slice(0, -1).trimEnd();
  let end = 0;
  while (end < inner.length) {
    const ch = inner.charCodeAt(end);
    const isNameChar =
      (ch >= 97 && ch <= 122) ||
      (ch >= 65 && ch <= 90) ||
      (ch >= 48 && ch <= 57) ||
      ch === 45 ||
      ch === 58;
    if (!isNameChar) break;
    end += 1;
  }
  return { isClose, name: inner.slice(0, end).toLowerCase(), selfClosing };
}

function htmlToReadableText(html: string): string {
  const parts: string[] = [];
  let skipTag: string | null = null;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      if (skipTag === null) parts.push(html.slice(i));
      break;
    }
    if (skipTag === null && lt > i) {
      parts.push(html.slice(i, lt));
    }
    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4);
      i = commentEnd === -1 ? html.length : commentEnd + 3;
      if (skipTag === null) parts.push(' ');
      continue;
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) break;
    const { isClose, name, selfClosing } = parseTagHeader(html.slice(lt + 1, gt));
    i = gt + 1;
    if (skipTag !== null) {
      if (isClose && name === skipTag) {
        skipTag = null;
        parts.push(' ');
      }
      continue;
    }
    if (name === '') {
      parts.push('<');
      i = lt + 1;
      continue;
    }
    if (!isClose && !selfClosing && SKIP_CONTENT_TAGS.includes(name)) {
      skipTag = name;
      continue;
    }
    if (name === 'br' || (isClose && BLOCK_BREAK_TAGS.includes(name))) {
      parts.push('\n');
    } else {
      parts.push(' ');
    }
  }
  return decodeHtmlEntities(parts.join(''))
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function executeWebFetch(
  request: WebFetchRequest,
  options: WebFetchOptions = {},
): Promise<WebFetchResult> {
  const { proxy } = envProxyPlan(options.env ?? process.env);
  const allowFakeIpWhenProxied = proxy !== null;
  const proxyDispatcher =
    options.fetchImpl === undefined && options.env !== undefined && proxy !== null
      ? new EnvHttpProxyAgent(proxy)
      : undefined;
  const fetchImpl: typeof fetch =
    options.fetchImpl ??
    (proxyDispatcher !== undefined
      ? async (input, init) => {
          const res = await undiciFetch(input instanceof Request ? input.url : input, {
            ...(init as Parameters<typeof undiciFetch>[1]),
            dispatcher: proxyDispatcher,
          });
          return undiciResponseToWebResponse(res);
        }
      : fetch);
  const dnsLookupImpl =
    options.dnsLookupImpl ?? ((hostname: string) => dns.lookup(hostname, { all: true }));
  const maxChars = Math.min(
    WEB_FETCH_MAX_MAX_CHARS,
    Math.max(WEB_FETCH_MIN_MAX_CHARS, Math.trunc(request.maxChars ?? WEB_FETCH_DEFAULT_MAX_CHARS)),
  );

  let currentUrl = await assertSafePublicUrl(
    request.url.trim(),
    dnsLookupImpl,
    allowFakeIpWhenProxied,
  );
  let response: Response | null = null;
  let activeTimer: ReturnType<typeof setTimeout> | null = null;
  const clearActiveTimer = () => {
    if (activeTimer !== null) {
      clearTimeout(activeTimer);
      activeTimer = null;
    }
  };
  let rawBuffer: Buffer;
  try {
    for (let hop = 0; hop <= WEB_FETCH_MAX_REDIRECTS; hop += 1) {
      const controller = new AbortController();
      clearActiveTimer();
      activeTimer = setTimeout(() => controller.abort(), WEB_FETCH_TIMEOUT_MS);
      response = await fetchImpl(currentUrl.toString(), {
        method: 'GET',
        redirect: 'manual',
        signal: controller.signal,
        headers: {
          'User-Agent': WEB_FETCH_USER_AGENT,
          Accept:
            'text/html,application/xhtml+xml,text/plain,text/markdown,application/json;q=0.9,*/*;q=0.1',
        },
      });

      const location = response.headers.get('location');
      if (response.status >= 300 && response.status < 400 && location !== null) {
        clearActiveTimer();
        if (hop === WEB_FETCH_MAX_REDIRECTS) {
          throw new HttpError(502, `Too many redirects while fetching ${request.url}`);
        }
        const nextRaw = new URL(location, currentUrl).toString();
        currentUrl = await assertSafePublicUrl(nextRaw, dnsLookupImpl, allowFakeIpWhenProxied);
        continue;
      }
      break;
    }

    if (response === null) {
      throw new HttpError(502, `No response received for ${request.url}`);
    }
    rawBuffer = Buffer.from(await response.arrayBuffer());
  } finally {
    clearActiveTimer();
    await proxyDispatcher?.close().catch(() => {});
  }
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  const limited =
    rawBuffer.length > WEB_FETCH_MAX_BYTES ? rawBuffer.subarray(0, WEB_FETCH_MAX_BYTES) : rawBuffer;
  const body = limited.toString('utf8');
  const isHtml = /text\/html|application\/xhtml\+xml/i.test(contentType);
  const title = isHtml ? extractTitle(body) : null;
  const readable = isHtml ? htmlToReadableText(body) : body.trim();
  const truncated = rawBuffer.length > WEB_FETCH_MAX_BYTES || readable.length > maxChars;
  const content = readable.length > maxChars ? readable.slice(0, maxChars) : readable;

  return {
    url: request.url.trim(),
    finalUrl: currentUrl.toString(),
    status: response.status,
    contentType,
    title,
    content,
    truncated,
  };
}
