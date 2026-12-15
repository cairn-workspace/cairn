import { loadEnDict } from './i18n/dict.js';
import { applyLocaleLang, readStoredLocale } from './i18n/locale.js';
import { armBootSearchShortcut } from './keymap/boot-search.js';
import { trackPointerFocus } from './pointer-focus.js';
import { safeLocalStorage, safeSessionStorage } from './safe-storage.js';
import { followSystemTheme, paintTheme, readStoredTheme } from './theme.js';
import './styles/fonts.css';
import './styles/motion.css';
import './styles/app.css';

const bootStorage = safeLocalStorage();
paintTheme(readStoredTheme(bootStorage));
followSystemTheme(bootStorage);
applyLocaleLang(readStoredLocale(bootStorage));
trackPointerFocus();
armBootSearchShortcut();

function syncPageHidden(): void {
  document.documentElement.dataset.pageHidden =
    document.visibilityState === 'hidden' ? 'true' : 'false';
}
syncPageHidden();
document.addEventListener('visibilitychange', syncPageHidden);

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
  void Promise.all([import('react'), import('react-dom/client')]).then(() => {
    window.setTimeout(() => {
      void Promise.all([import('react-router'), import('@tanstack/react-query')]).then(() => {
        window.setTimeout(() => {
          void import('./api/provider.js').then(() => {
            window.setTimeout(() => {
              void Promise.all([import('./App.js'), import('./desktop-shell.js')]).then(
                ([{ mountApp, router }, desktopShell]) => {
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
                  window.setTimeout(() => {
                    void import('./components/ui/button.js').then(() => {
                      window.setTimeout(() => {
                        mountApp(rootContainer);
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
                      }, 0);
                    });
                  }, 0);
                },
              );
            }, 0);
          });
        }, 0);
      });
    }, 0);
  });
}

if (readStoredLocale(bootStorage) === 'en') {
  void loadEnDict()
    .catch((error) => console.debug('cairn: recoverable operation failed', error))
    .finally(() => window.setTimeout(mount, 0));
} else {
  window.setTimeout(mount, 0);
}
