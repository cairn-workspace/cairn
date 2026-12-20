import {
  DEFAULT_DARK_PREVIEW_TOKENS,
  DEFAULT_LIGHT_PREVIEW_TOKENS,
  PREVIEW_HOST_TOKEN_MAP,
  PREVIEW_THEME_SYNC_TYPE,
  type PreviewThemeMode,
  type PreviewThemeSync,
} from './srcdoc-html.js';

export {
  buildPreviewSandboxShim,
  buildPreviewThemeSyncPayload,
  designSrcdoc,
  FRAME_SANDBOX,
  injectBeforeBodyEnd,
  PREVIEW_THEME_SYNC_TYPE,
  type PreviewThemeMode,
  type PreviewThemeSync,
  withPreviewCsp,
} from './srcdoc-html.js';

export function readHostPreviewTheme(
  doc: Document | undefined = typeof document !== 'undefined' ? document : undefined,
): PreviewThemeSync {
  const isLight = doc?.documentElement?.classList.contains('light') ?? false;
  const theme: PreviewThemeMode = isLight ? 'light' : 'dark';
  const defaults = theme === 'light' ? DEFAULT_LIGHT_PREVIEW_TOKENS : DEFAULT_DARK_PREVIEW_TOKENS;
  const tokens: Record<string, string> = { ...defaults };

  if (doc !== undefined && typeof getComputedStyle === 'function') {
    const cs = getComputedStyle(doc.documentElement);
    for (const [hostVar, previewVar] of PREVIEW_HOST_TOKEN_MAP) {
      const value = cs.getPropertyValue(hostVar).trim();
      if (value !== '') {
        tokens[previewVar] = value;
      }
    }
  }

  return { theme, tokens };
}

export function postPreviewThemeSync(
  frameWindow: Window | null | undefined,
  themeSync: PreviewThemeSync,
): void {
  if (frameWindow == null) return;
  try {
    frameWindow.postMessage(
      {
        type: PREVIEW_THEME_SYNC_TYPE,
        theme: themeSync.theme,
        tokens: themeSync.tokens,
      },
      '*',
    );
  } catch (error) {
    console.debug('cairn: theme sync postMessage skipped', error);
  }
}

export const PREVIEW_OPEN_LINK_TYPE = 'od:preview-open-link';

export function safePreviewOpenLinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol === 'http:' ||
      parsed.protocol === 'https:' ||
      parsed.protocol === 'mailto:'
    ) {
      return parsed.href;
    }
    return null;
  } catch {
    return null;
  }
}

export function handlePreviewOpenLinkMessage(
  event: Pick<MessageEvent, 'source' | 'data'>,
  frameWindow: MessageEventSource | null | undefined,
  openUrl: (url: string) => void = (url) => {
    window.open(url, '_blank', 'noopener,noreferrer');
  },
): boolean {
  if (frameWindow == null || event.source !== frameWindow) return false;
  const data: unknown = event.data;
  if (typeof data !== 'object' || data === null) return false;
  const msg = data as Record<string, unknown>;
  if (msg.type !== PREVIEW_OPEN_LINK_TYPE) return false;
  const url = safePreviewOpenLinkUrl(msg.url);
  if (url === null) return false;
  openUrl(url);
  return true;
}
