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

interface DesktopIpc {
  invoke: (command: string, args: Record<string, unknown>) => Promise<unknown>;
}

// The desktop webview drops window.open (WebView2 and WKWebView open no window without a host handler);
// Tauri's opener plugin hands the link to the system default browser instead.
export function openInDefaultBrowser(href: string): void {
  const ipc = (window as Window & { __TAURI_INTERNALS__?: DesktopIpc }).__TAURI_INTERNALS__;
  if (ipc === undefined) {
    window.open(href, '_blank', 'noopener,noreferrer');
    return;
  }
  ipc.invoke('plugin:opener|open_url', { url: href }).catch((error: unknown) => {
    console.error('cairn: the desktop app could not open the link', error);
  });
}

export function openExternalUrl(url: string | null | undefined, vendor?: AccountVendor): boolean {
  const href = safeExternalHref(url, vendor);
  if (href === undefined) return false;
  openInDefaultBrowser(href);
  return true;
}
