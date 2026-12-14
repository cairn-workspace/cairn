import { useEffect } from 'react';

const DESKTOP_SHELL_UA = 'CairnDesktop/mac';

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

export function useDesktopLocaleSync(locale: 'zh' | 'en'): void {
  useEffect(() => {
    (window as DesktopShellLocaleWindow).cairnDesktop?.shell?.setLocale?.(locale);
  }, [locale]);
}
