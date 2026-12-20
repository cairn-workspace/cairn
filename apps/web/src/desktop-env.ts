import { useEffect } from 'react';

const DESKTOP_SHELL_UA = 'CairnDesktop/';
const WINDOWS_DESKTOP_SHELL_UA = 'CairnDesktop/windows';

interface DesktopShellLocaleWindow extends Window {
  cairnDesktop?: {
    shell?: {
      setLocale?: (locale: 'zh' | 'en') => void;
    };
  };
}

export function isDesktopShell(): boolean {
  if (typeof window === 'undefined') return false;
  if ((window as DesktopShellLocaleWindow).cairnDesktop !== undefined) return true;
  return typeof navigator !== 'undefined' && navigator.userAgent.includes(DESKTOP_SHELL_UA);
}

/** The Windows app has no menu bar and draws its own window controls; the page answers the keys a menu would carry. */
export function isWindowsDesktopShell(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.userAgent === 'string' &&
    navigator.userAgent.includes(WINDOWS_DESKTOP_SHELL_UA)
  );
}

export function useDesktopLocaleSync(locale: 'zh' | 'en'): void {
  useEffect(() => {
    (window as DesktopShellLocaleWindow).cairnDesktop?.shell?.setLocale?.(locale);
  }, [locale]);
}

export type WindowControlAction = 'minimize' | 'toggle-maximize' | 'close';

export interface SnapTarget {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DesktopWindowFrameBridge {
  control: (action: WindowControlAction) => Promise<unknown> | undefined;
  isMaximized: () => Promise<boolean>;
  onMaximizedChange: (listener: (maximized: boolean) => void) => () => void;
  setSnapTarget: (target: SnapTarget | null) => Promise<unknown> | undefined;
  onSnapPointer: (listener: (kind: 'enter' | 'leave' | 'down' | 'up') => void) => () => void;
}

export function desktopWindowFrame(win: Window = window): DesktopWindowFrameBridge | null {
  return (
    (win as Window & { cairnDesktop?: { windowFrame?: DesktopWindowFrameBridge } }).cairnDesktop
      ?.windowFrame ?? null
  );
}
