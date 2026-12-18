export interface PageKey {
  key: string;
  meta: boolean;
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
}

export const FORWARDED_APP_KEYS: readonly { key: string; meta?: boolean; shift?: boolean }[] = [
  { key: 'k', meta: true },
  { key: 'Escape' },
  { key: 'n', meta: true },
  { key: 'f', meta: true },
  { key: ',', meta: true },
  { key: '[', meta: true },
  { key: ']', meta: true },
  { key: 'k', meta: true, shift: true },
];

export function isForwardedKey(event: PageKey): boolean {
  return FORWARDED_APP_KEYS.some(
    (entry) =>
      entry.key === event.key &&
      (entry.meta ?? false) === event.meta &&
      (entry.shift ?? false) === event.shift &&
      !event.ctrl &&
      !event.alt,
  );
}

export function keyDispatchScript(event: PageKey): string {
  const init = JSON.stringify({
    key: event.key,
    metaKey: event.meta,
    ctrlKey: event.ctrl,
    altKey: event.alt,
    shiftKey: event.shift,
    bubbles: true,
    cancelable: true,
  });
  return `(function(){var t=document.activeElement||document.body;var i=${init};t.dispatchEvent(new KeyboardEvent('keydown',i));t.dispatchEvent(new KeyboardEvent('keyup',i));})();`;
}
