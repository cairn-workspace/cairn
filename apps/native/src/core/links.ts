export type LinkVerdict =
  | { kind: 'inside' }
  | { kind: 'native'; route: string }
  | { kind: 'system-browser'; url: string }
  | { kind: 'refuse' };

export interface LinkContext {
  hostOrigin: string;
  isNativeRoute: (path: string) => boolean;
}

const BROWSER_SCHEMES = new Set(['https:', 'http:', 'mailto:']);

export function classifyLink(rawHref: string, context: LinkContext): LinkVerdict {
  let url: URL;
  try {
    url = new URL(rawHref, context.hostOrigin);
  } catch {
    return { kind: 'refuse' };
  }
  if (url.protocol === 'cairn:') {
    const path = `/${url.host}${url.pathname}`.replace(/\/+$/, '') || '/';
    return { kind: 'native', route: path };
  }
  if (!BROWSER_SCHEMES.has(url.protocol)) return { kind: 'refuse' };
  if (url.origin === context.hostOrigin) {
    const route = `${url.pathname}${url.search}`;
    return context.isNativeRoute(route) ? { kind: 'native', route } : { kind: 'inside' };
  }
  return { kind: 'system-browser', url: url.toString() };
}
