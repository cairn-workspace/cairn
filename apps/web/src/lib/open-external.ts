import { type AccountVendor, isVendorLoginUrl, parseHttpsUrl } from '@cairn/shared';

export function safeExternalHref(
  url: string | null | undefined,
  vendor?: AccountVendor,
): string | undefined {
  if (url === null || url === undefined) return undefined;
  const parsed = parseHttpsUrl(url);
  if (parsed === null) return undefined;
  if (vendor !== undefined && !isVendorLoginUrl(vendor, url)) return undefined;
  return parsed.href;
}

export function openExternalUrl(url: string | null | undefined, vendor?: AccountVendor): boolean {
  const href = safeExternalHref(url, vendor);
  if (href === undefined) return false;
  window.open(href, '_blank', 'noopener,noreferrer');
  return true;
}
