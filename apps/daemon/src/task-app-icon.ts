import { TASK_APP_ICON_MAX, TASK_APP_ICON_TYPES } from '@cairn/shared';

const FETCH_TIMEOUT_MS = 2_000;
const REDIRECTS_MAX = 3;
const PAGE_MAX_BYTES = 256 * 1024;
const ICON_MAX_BYTES = Math.floor(((TASK_APP_ICON_MAX - 64) * 3) / 4);
const LINK_TAG = /<link\b[^>]*>/gi;
const attribute = (tag: string, name: string): string | undefined => {
  const found = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(tag);
  return (found?.[1] ?? found?.[2] ?? found?.[3])?.replaceAll('&amp;', '&');
};

function iconLinks(html: string): string[] {
  return [...html.matchAll(LINK_TAG)].flatMap(([tag]) => {
    const rel = attribute(tag, 'rel')?.toLowerCase().split(/\s+/) ?? [];
    const href = attribute(tag, 'href');
    return href !== undefined && (rel.includes('icon') || rel.includes('apple-touch-icon'))
      ? [href]
      : [];
  });
}

async function readLimited(response: Response, limit: number): Promise<Buffer | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function load(url: URL, hops = REDIRECTS_MAX): Promise<Response | null> {
  const response = await fetch(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (response.ok) return response;
  await response.body?.cancel();
  const location = response.headers.get('location');
  if (location === null || hops === 0) return null;
  const next = new URL(location, url);
  return next.origin === url.origin ? load(next, hops - 1) : null;
}

function encoded(type: string | undefined, bytes: Buffer | null): string | undefined {
  const known = TASK_APP_ICON_TYPES.find((candidate) => candidate === type);
  if (known === undefined || bytes === null || bytes.length === 0) return undefined;
  if (bytes.length > ICON_MAX_BYTES) return undefined;
  return `data:${known};base64,${bytes.toString('base64')}`;
}

async function iconAt(href: string, page: URL): Promise<string | undefined> {
  const inline = /^data:([^;,]+)([^,]*),(.*)$/s.exec(href);
  if (inline) {
    const [, type, options, data = ''] = inline;
    const bytes = options?.includes('base64')
      ? Buffer.from(data, 'base64')
      : Buffer.from(decodeURIComponent(data));
    return encoded(type?.toLowerCase(), bytes);
  }
  const url = new URL(href, page);
  if (url.origin !== page.origin) return undefined;
  const response = await load(url);
  if (response === null) return undefined;
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
  return encoded(type, await readLimited(response, ICON_MAX_BYTES));
}

export async function readAppIcon(port: number): Promise<string | undefined> {
  const page = new URL(`http://localhost:${port}/`);
  try {
    const response = await load(page);
    if (response === null) return undefined;
    const html = await readLimited(response, PAGE_MAX_BYTES);
    for (const href of iconLinks(html?.toString('utf8') ?? '')) {
      const icon = await iconAt(href, new URL(response.url)).catch(() => undefined);
      if (icon !== undefined) return icon;
    }
  } catch {
    return undefined;
  }
  return undefined;
}
