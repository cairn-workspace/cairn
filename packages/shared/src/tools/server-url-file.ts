export const SERVER_URL_FILE_NAME = 'server-url';

export function formatServerConnectUrl(address: string, port: number): string {
  const trimmed = address.trim().replace(/^\[|\]$/g, '');
  const connectHost =
    trimmed === '' || trimmed === '0.0.0.0'
      ? '127.0.0.1'
      : trimmed === '::' || trimmed === '::1'
        ? '[::1]'
        : trimmed.includes(':')
          ? `[${trimmed}]`
          : trimmed;
  return `http://${connectHost}:${port}`;
}

export function parseServerUrlFile(content: string): string | null {
  const raw = content.trim();
  if (raw.length === 0) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const normalized = `${parsed.origin}${parsed.pathname === '/' ? '' : parsed.pathname}`;
  return normalized.endsWith('/') ? normalized.slice(0, -1) : normalized;
}
