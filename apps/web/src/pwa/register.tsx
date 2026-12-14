import { useEffect } from 'react';
import { Outlet, useNavigate } from 'react-router';
import { readStoredToken, syncPushAuthToken } from '../api/auth.js';

const SW_URL = '/sw.js';
const NAV_CACHE = 'nav';
const NAV_SLOT = '/__pending-nav';

async function consumePendingNav(route: (href: string) => void): Promise<void> {
  try {
    const cache = await caches.open(NAV_CACHE);
    const response = await cache.match(NAV_SLOT);
    if (response == null) return;
    await cache.delete(NAV_SLOT);
    const payload: unknown = await response.json();
    const href = (payload as { href?: unknown }).href;
    if (typeof href === 'string' && href !== '') route(href);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

export function startPwaBridge(navigate: (href: string) => void): () => void {
  if (!('serviceWorker' in navigator)) return () => {};
  void syncPushAuthToken(readStoredToken());
  navigator.serviceWorker.register(SW_URL).catch((error) => {
    console.debug('cairn: recoverable operation failed', error);
  });
  const onMessage = (event: MessageEvent) => {
    const data = event.data as { type?: unknown; href?: unknown } | null;
    if (data?.type === 'notificationclick' && typeof data.href === 'string') {
      navigate(data.href);
      void caches
        .open(NAV_CACHE)
        .then((cache) => cache.delete(NAV_SLOT))
        .catch((error) => {
          console.debug('cairn: recoverable operation failed', error);
        });
    }
  };
  navigator.serviceWorker.addEventListener('message', onMessage);
  void consumePendingNav(navigate);
  return () => navigator.serviceWorker.removeEventListener('message', onMessage);
}

export function PwaBridge() {
  const navigate = useNavigate();
  useEffect(() => startPwaBridge((href) => navigate(href)), [navigate]);
  return <Outlet />;
}
