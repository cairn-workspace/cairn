export function routeForDeepLink(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== 'cairn:') return null;
  const path = `/${url.host}${url.pathname}`.replace(/\/+$/, '');
  if (
    path === '/app' ||
    path.startsWith('/app/') ||
    path === '/native/hosts' ||
    path === '/native/about'
  ) {
    return `${path}${url.search}`;
  }
  return null;
}
