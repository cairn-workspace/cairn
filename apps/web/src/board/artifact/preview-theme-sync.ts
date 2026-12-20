import { type RefObject, useEffect, useRef } from 'react';
import { type PreviewThemeSync, postPreviewThemeSync, readHostPreviewTheme } from './srcdoc.js';

export function useInitialPreviewTheme(): PreviewThemeSync {
  const themeRef = useRef<PreviewThemeSync | null>(null);
  if (themeRef.current === null) {
    themeRef.current = readHostPreviewTheme();
  }
  return themeRef.current;
}

export function useSyncPreviewIframeTheme(frameRef: RefObject<HTMLIFrameElement | null>): void {
  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const pushTheme = () => {
      postPreviewThemeSync(frameRef.current?.contentWindow, readHostPreviewTheme());
    };
    const observer = new MutationObserver(pushTheme);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style'],
    });
    const frame = frameRef.current;
    frame?.addEventListener('load', pushTheme);
    return () => {
      observer.disconnect();
      frame?.removeEventListener('load', pushTheme);
    };
  }, [frameRef]);
}
