import { DESKTOP_TRAY_PATH, type DesktopPresenceState } from '@cairn/shared';
import { useEffect } from 'react';
import { api } from '../api/client.js';
import { readNotifyPref } from '../board/notify-pref.js';
import { desktopPresence } from '../desktop-shell.js';
import { safeLocalStorage } from '../safe-storage.js';

const browserTabId = `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

let cachedDesktopClientId: string | null = null;
let clientPresenceSeq = 0;
let currentActiveThreadId: string | null = null;
let latestDesktopFocused: boolean | null = null;
const activeThreadListeners = new Set<() => void>();
const desktopFocusListeners = new Set<() => void>();

function updateDesktopFocused(next: DesktopPresenceState | null): void {
  const focused =
    next === null ? null : next.mainWindowOpen && next.windowFocused && !next.screenLocked;
  if (focused === latestDesktopFocused) return;
  latestDesktopFocused = focused;
  for (const listener of desktopFocusListeners) listener();
}

export function isDesktopWindowFocused(): boolean | null {
  return latestDesktopFocused;
}

export function subscribeDesktopFocus(listener: () => void): () => void {
  desktopFocusListeners.add(listener);
  return () => {
    desktopFocusListeners.delete(listener);
  };
}

const NO_HUMAN_ACTIVITY_SEC = 10_000_000;

function nextClientSeq(bridge: { nextSeq?: () => number } | null): number {
  const sharedSeq = bridge?.nextSeq?.();
  if (typeof sharedSeq === 'number' && Number.isFinite(sharedSeq) && sharedSeq >= 0) {
    return sharedSeq;
  }
  clientPresenceSeq += 1;
  return clientPresenceSeq;
}

function notifyActiveThreadListeners(): void {
  for (const listener of activeThreadListeners) listener();
}

export function visibleThreadId(): string | null {
  if (latestDesktopFocused === false) return null;
  if (typeof document === 'undefined' || document.visibilityState !== 'visible') return null;
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) return null;
  return currentActiveThreadId;
}

export function isAutomationClient(): boolean {
  if (typeof navigator !== 'undefined' && navigator.webdriver === true) return true;
  if (typeof window === 'undefined') return false;
  return (window as Window & { __cairnAutomation?: boolean }).__cairnAutomation === true;
}

function desktopIdleSeconds(state: DesktopPresenceState): number {
  const value = state.systemIdleSec;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return NO_HUMAN_ACTIVITY_SEC;
  }
  return Math.floor(value);
}

export async function resolveCurrentClientId(): Promise<string> {
  const bridge = desktopPresence();
  if (bridge !== null) {
    try {
      const state = await bridge.state();
      if (state?.clientId !== undefined && state.clientId !== '') {
        cachedDesktopClientId = state.clientId;
        return state.clientId;
      }
    } catch (error) {
      console.debug('cairn: recoverable operation failed', error);
    }
    if (cachedDesktopClientId !== null) return cachedDesktopClientId;
  }
  return browserTabId;
}

export function useThreadPresence(
  teamId: string | null | undefined,
  todoId: string | undefined,
  enabled: boolean,
): void {
  useEffect(() => {
    if (!enabled || teamId == null || todoId === undefined) return;
    const prev = currentActiveThreadId;
    currentActiveThreadId = todoId;
    notifyActiveThreadListeners();
    return () => {
      if (currentActiveThreadId === todoId) {
        currentActiveThreadId = prev === todoId ? null : prev;
        notifyActiveThreadListeners();
      }
    };
  }, [teamId, todoId, enabled]);
}

function webHasNotificationPermission(): boolean {
  return typeof Notification !== 'undefined' && Notification.permission === 'granted';
}

export function useClientPresence(teamId: string | undefined, enabled: boolean): void {
  useEffect(() => {
    if (!enabled || teamId === undefined) return;
    if (isAutomationClient()) return;
    const isTray = typeof window !== 'undefined' && window.location.pathname === DESKTOP_TRAY_PATH;
    const path = `/api/teams/${encodeURIComponent(teamId)}/presence`;
    const bridge = desktopPresence();
    let active = true;
    let latestDesktop: (DesktopPresenceState & { clientId?: string }) | null = null;
    let lastPostedClientId: string | null = null;
    let lastWebActivityMs: number | null = null;

    const webIdleSeconds = () =>
      lastWebActivityMs === null
        ? NO_HUMAN_ACTIVITY_SEC
        : Math.min(
            NO_HUMAN_ACTIVITY_SEC,
            Math.floor(Math.max(0, Date.now() - lastWebActivityMs) / 1000),
          );

    const buildPayload = () => {
      const notifyEnabled = readNotifyPref(safeLocalStorage()) !== 'off';
      if (bridge !== null) {
        if (latestDesktop === null) return null;
        if (isTray && latestDesktop.mainWindowOpen !== false) return null;
        const clientId = latestDesktop.clientId ?? cachedDesktopClientId ?? browserTabId;
        const focused =
          !isTray &&
          (latestDesktop.windowFocused ??
            (document.visibilityState === 'visible' &&
              (typeof document.hasFocus !== 'function' || document.hasFocus())));
        return {
          clientId,
          kind: 'desktop' as const,
          focused,
          activeThreadId: focused ? currentActiveThreadId : null,
          screenLocked: latestDesktop.screenLocked ?? false,
          systemIdleSec: desktopIdleSeconds(latestDesktop),
          canNotify: notifyEnabled && latestDesktop.canNotify !== false,
        };
      }
      const focused =
        document.visibilityState === 'visible' &&
        (typeof document.hasFocus !== 'function' || document.hasFocus());
      return {
        clientId: cachedDesktopClientId ?? browserTabId,
        kind: 'web' as const,
        focused,
        activeThreadId: focused ? currentActiveThreadId : null,
        screenLocked: false,
        systemIdleSec: webIdleSeconds(),
        canNotify: notifyEnabled && webHasNotificationPermission(),
      };
    };

    const sendPresence = () => {
      if (!active) return;
      const payload = buildPayload();
      if (payload === null) return;
      const seq = nextClientSeq(bridge);
      lastPostedClientId = payload.clientId;
      void api
        .post(path, { ...payload, seq })
        .catch((error) => console.debug('cairn: recoverable operation failed', error));
    };

    const refreshDesktopAndSend = () => {
      if (bridge === null) {
        sendPresence();
        return;
      }
      void bridge
        .state()
        .then((next) => {
          if (!active || next === null) return;
          latestDesktop = next;
          updateDesktopFocused(next);
          if (next.clientId !== undefined && next.clientId !== '') {
            cachedDesktopClientId = next.clientId;
          }
          sendPresence();
        })
        .catch((error) => {
          console.debug('cairn: recoverable operation failed', error);
        });
    };

    const sendDelete = (keepalive = false) => {
      if (lastPostedClientId === null) return;
      const clientId = lastPostedClientId;
      lastPostedClientId = null;
      const seq = nextClientSeq(bridge);
      if (keepalive && typeof fetch === 'function') {
        void fetch(path, {
          method: 'DELETE',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ clientId, seq }),
          keepalive: true,
        }).catch((error) => {
          console.debug('cairn: recoverable operation failed', error);
        });
        return;
      }
      void api
        .del(path, { clientId, seq })
        .catch((error) => console.debug('cairn: recoverable operation failed', error));
    };

    const markActivity = () => {
      if (bridge !== null) return;
      lastWebActivityMs = Date.now();
      sendPresence();
    };
    const onFocus = () => {
      markActivity();
      if (bridge !== null) refreshDesktopAndSend();
      else sendPresence();
    };
    const onBlur = () => {
      if (bridge !== null) refreshDesktopAndSend();
      else sendPresence();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') markActivity();
      if (bridge !== null) refreshDesktopAndSend();
      else sendPresence();
    };
    const onPageHide = () => sendDelete(true);

    if (bridge !== null) refreshDesktopAndSend();
    else sendPresence();
    const timer = setInterval(refreshDesktopAndSend, 30_000);
    activeThreadListeners.add(sendPresence);
    document.addEventListener('visibilitychange', onVisibilityChange);
    window.addEventListener('focus', onFocus);
    window.addEventListener('blur', onBlur);
    window.addEventListener('storage', sendPresence);
    window.addEventListener('pointerdown', markActivity, true);
    window.addEventListener('input', markActivity, true);
    window.addEventListener('wheel', markActivity, { capture: true, passive: true });
    window.addEventListener('touchstart', markActivity, { capture: true, passive: true });
    window.addEventListener('pagehide', onPageHide);

    const unsubDesktop =
      bridge?.subscribe((next) => {
        if (!active) return;
        latestDesktop = next;
        updateDesktopFocused(next);
        if (next.clientId !== undefined && next.clientId !== '') {
          cachedDesktopClientId = next.clientId;
        }
        sendPresence();
      }) ?? (() => {});

    return () => {
      active = false;
      updateDesktopFocused(null);
      clearInterval(timer);
      unsubDesktop();
      activeThreadListeners.delete(sendPresence);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('storage', sendPresence);
      window.removeEventListener('pointerdown', markActivity, true);
      window.removeEventListener('input', markActivity, true);
      window.removeEventListener('wheel', markActivity, { capture: true });
      window.removeEventListener('touchstart', markActivity, { capture: true });
      window.removeEventListener('pagehide', onPageHide);
      sendDelete(false);
    };
  }, [teamId, enabled]);
}
