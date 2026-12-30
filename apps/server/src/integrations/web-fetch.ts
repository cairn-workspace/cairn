import dns from 'node:dns/promises';
import net from 'node:net';
import { HttpError } from '../lib/errors.js';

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
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isBlockedIpv6(rawIp: string): boolean {
  const ip = rawIp.toLowerCase().split('%')[0] ?? '';
  if (ip === '::' || ip === '::1') return true;
  if (ip.startsWith('::ffff:')) {
    const mapped = ip.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isBlockedIpv4(mapped);
    return true;
  }
  if (ip.startsWith('fc') || ip.startsWith('fd')) return true;
  if (/^fe[89ab]/.test(ip)) return true;
  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const family = net.isIP(rawIp);
  if (family === 4) return isBlockedIpv4(rawIp);
  if (family === 6) return isBlockedIpv6(rawIp);
  return true;
}

function isBlockedHostnameLiteral(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/\.$/, '');
  if (
    lower === '' ||
    lower === 'localhost' ||
    lower.endsWith('.localhost') ||
    lower.endsWith('.local') ||
    lower === 'metadata.google.internal'
  ) {
    return true;
  }
  return false;
}

async function assertSafePublicUrl(
  rawUrl: string,
  dnsLookupImpl: (hostname: string) => Promise<readonly { address: string }[]>,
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
    throw new HttpError(403, `Blocked private or local host: ${hostname}`);
  }
  const ipFamily = net.isIP(hostname);
  if (ipFamily !== 0) {
    if (isBlockedIpAddress(hostname)) {
      throw new HttpError(403, `Blocked private or loopback IP: ${hostname}`);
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
    if (isBlockedIpAddress(entry.address)) {
      throw new HttpError(403, `Blocked host resolving to private/loopback IP: ${hostname}`);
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
  const fetchImpl = options.fetchImpl ?? fetch;
  const dnsLookupImpl =
    options.dnsLookupImpl ?? ((hostname: string) => dns.lookup(hostname, { all: true }));
  const maxChars = Math.min(
    WEB_FETCH_MAX_MAX_CHARS,
    Math.max(WEB_FETCH_MIN_MAX_CHARS, Math.trunc(request.maxChars ?? WEB_FETCH_DEFAULT_MAX_CHARS)),
  );

  let currentUrl = await assertSafePublicUrl(request.url.trim(), dnsLookupImpl);
  let response: Response | null = null;
  for (let hop = 0; hop <= WEB_FETCH_MAX_REDIRECTS; hop += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEB_FETCH_TIMEOUT_MS);
    try {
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
    } finally {
      clearTimeout(timer);
    }

    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location !== null) {
      if (hop === WEB_FETCH_MAX_REDIRECTS) {
        throw new HttpError(502, `Too many redirects while fetching ${request.url}`);
      }
      const nextRaw = new URL(location, currentUrl).toString();
      currentUrl = await assertSafePublicUrl(nextRaw, dnsLookupImpl);
      continue;
    }
    break;
  }

  if (response === null) {
    throw new HttpError(502, `No response received for ${request.url}`);
  }
  const contentType = response.headers.get('content-type') ?? 'application/octet-stream';
  const rawBuffer = Buffer.from(await response.arrayBuffer());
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
