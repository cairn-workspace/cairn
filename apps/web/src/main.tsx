import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import {
  followDesktopNavigation,
  markDesktopShell,
  showPendingRollbackNotice,
  syncDesktopFullScreen,
} from './desktop-shell.js';
import { loadEnDict } from './i18n/dict.js';
import { applyLocaleLang, readStoredLocale } from './i18n/locale.js';
import { armBootSearchShortcut } from './keymap/keymap.js';
import { trackPointerFocus } from './pointer-focus.js';
import { safeLocalStorage, safeSessionStorage } from './safe-storage.js';
import { entryScriptOf, reloadOnNewDeploy, reloadOnStaleBuild } from './stale-build-reload.js';
import { followSystemTheme, paintTheme, readStoredTheme } from './theme.js';
import './styles/fonts.css';
import './styles/motion.css';
import './styles/app.css';

const bootStorage = safeLocalStorage();
paintTheme(readStoredTheme(bootStorage));
if (markDesktopShell(document.documentElement, navigator.userAgent, window.location.pathname)) {
  syncDesktopFullScreen(document.documentElement);
}
followSystemTheme(bootStorage);
applyLocaleLang(readStoredLocale(bootStorage));
void showPendingRollbackNotice();
trackPointerFocus();

const prepareReload = () => {
  window.dispatchEvent(new Event('cairn:prepare-reload'));
};

reloadOnStaleBuild({
  target: window,
  storage: safeSessionStorage(),
  reload: () => window.location.reload(),
  prepareReload,
  isServerReachable: async () => {
    try {
      const response = await fetch('/', { cache: 'no-store', signal: AbortSignal.timeout(3_000) });
      return response.ok && entryScriptOf(await response.text()) !== null;
    } catch {
      return false;
    }
  },
  now: Date.now,
});
const currentEntry = entryScriptOf(document.documentElement.outerHTML);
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

const container = document.getElementById('root');
if (container == null) {
  throw new Error('#root missing in index.html');
}
const rootContainer = container;

armBootSearchShortcut();
const appPromise = import('./App.js');

function mount(): void {
  void appPromise.then(({ App, router }) => {
    followDesktopNavigation((path) => void router.navigate(path));
    createRoot(rootContainer).render(
      <StrictMode>
        <App />
      </StrictMode>,
    );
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
    .finally(mount);
} else {
  mount();
}
