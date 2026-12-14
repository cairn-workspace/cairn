import { loadEnDict } from './i18n/dict.js';
import { applyLocaleLang, readStoredLocale } from './i18n/locale.js';
import { safeLocalStorage, safeSessionStorage } from './safe-storage.js';
import { followSystemTheme, paintTheme, readStoredTheme } from './theme.js';
import './styles/fonts.css';
import './styles/motion.css';
import './styles/app.css';

const bootStorage = safeLocalStorage();
paintTheme(readStoredTheme(bootStorage));
followSystemTheme(bootStorage);
applyLocaleLang(readStoredLocale(bootStorage));

const container = document.getElementById('root');
if (container == null) {
  throw new Error('#root missing in index.html');
}
const rootContainer = container;

function scheduleDeferredBoot(): void {
  const prepareReload = () => {
    window.dispatchEvent(new Event('cairn:prepare-reload'));
  };
  void import('./pointer-focus.js').then(({ trackPointerFocus }) => trackPointerFocus());
  void import('./stale-build-reload.js').then(
    ({ entryScriptOf, reloadOnNewDeploy, reloadOnStaleBuild }) => {
      reloadOnStaleBuild({
        target: window,
        storage: safeSessionStorage(),
        reload: () => window.location.reload(),
        prepareReload,
        isServerReachable: async () => {
          try {
            const response = await fetch('/', {
              cache: 'no-store',
              signal: AbortSignal.timeout(3_000),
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
          currentEntry,
          latestEntry: async () => {
            const response = await fetch('/', { cache: 'no-store' });
            return response.ok ? entryScriptOf(await response.text()) : null;
          },
          visible: () => document.visibilityState === 'visible',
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

function mount(): void {
  void import('./keymap/keymap.js').then(({ armBootSearchShortcut }) => armBootSearchShortcut());
  void Promise.all([
    import('react'),
    import('react-dom/client'),
    import('./App.js'),
    import('./desktop-shell.js'),
  ]).then(([{ StrictMode }, { createRoot }, { App, router }, desktopShell]) => {
    if (
      desktopShell.markDesktopShell(
        document.documentElement,
        navigator.userAgent,
        window.location.pathname,
      )
    ) {
      desktopShell.syncDesktopFullScreen(document.documentElement);
    }
    desktopShell.followDesktopNavigation((path) => void router.navigate(path));
    void desktopShell.showPendingRollbackNotice();
    createRoot(rootContainer).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
    window.setTimeout(scheduleDeferredBoot, 50);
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
        window.setTimeout(() => boot.remove(), 240);
      });
    });
  });
}

if (readStoredLocale(bootStorage) === 'en') {
  void loadEnDict()
    .catch((error) => console.debug('cairn: recoverable operation failed', error))
    .finally(() => window.setTimeout(mount, 0));
} else {
  window.setTimeout(mount, 0);
}
