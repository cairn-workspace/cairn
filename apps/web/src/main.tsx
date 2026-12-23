import { loadEnDict } from './i18n/dict.js';
import { applyLocaleLang, readStoredLocale } from './i18n/locale.js';
import { keepSelectionThroughRowChanges } from './kept-range.js';
import { armBootSearchShortcut } from './keymap/boot-search.js';
import { trackPointerFocus } from './pointer-focus.js';
import { safeLocalStorage, safeSessionStorage } from './safe-storage.js';
import { trackSelectionHighlight } from './selection-highlight.js';
import { followSystemTheme, paintTheme, readStoredTheme } from './theme.js';
import './styles/fonts.css';
import './styles/motion.css';
import './styles/app.css';

const bootStorage = safeLocalStorage();
const BOOT_HEALTH_TIMEOUT_MS = 3_000;
const BOOT_FADE_REMOVE_MS = 240;
const DEFERRED_BOOT_DELAY_MS = 1_500;
paintTheme(readStoredTheme(bootStorage));
followSystemTheme(bootStorage);
applyLocaleLang(readStoredLocale(bootStorage));
trackPointerFocus();
trackSelectionHighlight();
keepSelectionThroughRowChanges();
armBootSearchShortcut();

function syncPageIdle(): void {
  const idle = document.visibilityState === 'hidden' || !document.hasFocus();
  document.documentElement.dataset.pageIdle = idle ? 'true' : 'false';
}
syncPageIdle();
document.addEventListener('visibilitychange', syncPageIdle);
window.addEventListener('focus', syncPageIdle);
window.addEventListener('blur', syncPageIdle);

const container = document.getElementById('root');
if (container == null) {
  throw new Error('#root missing in index.html');
}
const rootContainer = container;

function scheduleDeferredBoot(): void {
  const prepareReload = () => {
    window.dispatchEvent(new Event('cairn:prepare-reload'));
  };
  void import('./stale-build-reload.js').then(
    ({ entryScriptOf, OPEN_LAYER_SEL, reloadOnNewDeploy, reloadOnStaleBuild }) => {
      reloadOnStaleBuild({
        target: window,
        storage: safeSessionStorage(),
        reload: () => window.location.reload(),
        prepareReload,
        isServerReachable: async () => {
          try {
            const response = await fetch('/', {
              cache: 'no-store',
              signal: AbortSignal.timeout(BOOT_HEALTH_TIMEOUT_MS),
            });
            return response.ok && entryScriptOf(await response.text()) !== null;
          } catch {
            return false;
          }
        },
        now: Date.now,
      });
      const currentEntry =
        document
          .querySelector<HTMLScriptElement>('script[type="module"][src^="/assets/"]')
          ?.getAttribute('src') ?? null;
      if (currentEntry !== null) {
        reloadOnNewDeploy({
          target: document,
          windowTarget: window,
          currentEntry,
          latestEntry: async () => {
            const response = await fetch('/', { cache: 'no-store' });
            return response.ok ? entryScriptOf(await response.text()) : null;
          },
          visible: () => document.visibilityState === 'visible',
          focused: () => document.hasFocus(),
          focusInFrame: () => document.activeElement instanceof HTMLIFrameElement,
          openLayer: () => document.querySelector(OPEN_LAYER_SEL) !== null,
          storage: safeSessionStorage(),
          now: Date.now,
          reload: () => window.location.reload(),
          prepareReload,
          every: (run) => {
            const id = window.setInterval(run, 60_000);
            return () => window.clearInterval(id);
          },
        });
      }
    },
  );
}

function dismissBootOverlay(): void {
  requestAnimationFrame(() => {
    requestAnimationFrame(() => {
      const boot = document.getElementById('boot');
      if (boot === null) return;
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        boot.remove();
        return;
      }
      boot.style.pointerEvents = 'none';
      boot.style.opacity = '0';
      window.setTimeout(() => boot.remove(), BOOT_FADE_REMOVE_MS);
    });
  });
}

function isBoardEntryPath(pathname: string): boolean {
  return (
    pathname === '/' ||
    pathname === '/app' ||
    pathname === '/app/' ||
    pathname.startsWith('/app/todo')
  );
}

function isSettingsEntryPath(pathname: string): boolean {
  return pathname.startsWith('/app/settings');
}

function preloadRouteChunks(metaName: string): void {
  const content = document
    .querySelector<HTMLMetaElement>(`meta[name="${metaName}"]`)
    ?.getAttribute('content');
  if (!content) return;
  const existing = new Set<string>();
  for (const link of document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]')) {
    const href = link.getAttribute('href');
    if (href) existing.add(href);
  }
  for (const href of content.split(',')) {
    const trimmed = href.trim();
    if (!trimmed || existing.has(trimmed)) continue;
    existing.add(trimmed);
    const link = document.createElement('link');
    link.rel = 'modulepreload';
    link.crossOrigin = '';
    link.href = trimmed;
    document.head.appendChild(link);
  }
}

function warmRouteModules(): Promise<void> {
  const pathname = window.location.pathname;
  if (isBoardEntryPath(pathname)) {
    return Promise.all([
      import('./coordinator/chief-root.js').catch((error) =>
        console.debug('cairn: recoverable operation failed', error),
      ),
      import('./routes/board-page.js').catch((error) =>
        console.debug('cairn: recoverable operation failed', error),
      ),
    ]).then(() => undefined);
  }
  if (isSettingsEntryPath(pathname)) {
    return Promise.all([
      import('./coordinator/chief-root.js').catch((error) =>
        console.debug('cairn: recoverable operation failed', error),
      ),
      import('./settings/settings-page.js').catch((error) =>
        console.debug('cairn: recoverable operation failed', error),
      ),
    ]).then(() => undefined);
  }
  return Promise.resolve();
}

function hasPersistedQueryCache(storage: Storage | null): boolean {
  if (storage === null) return false;
  try {
    const raw = storage.getItem('cairn.query-cache.v1');
    return typeof raw === 'string' && raw.trim().length > 0;
  } catch {
    return false;
  }
}

function mount(): void {
  const pathname = window.location.pathname;
  if (isBoardEntryPath(pathname)) {
    preloadRouteChunks('cairn-preload-board');
  } else if (isSettingsEntryPath(pathname)) {
    preloadRouteChunks('cairn-preload-settings');
  }
  const enDictReady =
    readStoredLocale(bootStorage) === 'en'
      ? loadEnDict().catch((error) => console.debug('cairn: recoverable operation failed', error))
      : Promise.resolve();
  const appReady = Promise.all([import('./App.js'), import('./desktop-shell.js'), enDictReady]);
  const routeReady = warmRouteModules();
  const bootReady = hasPersistedQueryCache(bootStorage)
    ? Promise.all([appReady, routeReady]).then(([ready]) => ready)
    : appReady;
  void bootReady.then(([{ mountApp, router }, desktopShell]) => {
    if (desktopShell.markDesktopShell(document.documentElement, navigator.userAgent)) {
      desktopShell.syncDesktopFullScreen(document.documentElement);
    }
    desktopShell.followDesktopNavigation((path) => void router.navigate(path));
    void desktopShell.showPendingRollbackNotice();
    mountApp(rootContainer);
    window.setTimeout(scheduleDeferredBoot, DEFERRED_BOOT_DELAY_MS);
    dismissBootOverlay();
  });
}

mount();
